const config = require('../../config');
const { callCloud, uploadToCloud, getTempUrls } = require('../../utils/cloud');
const { prepareFeedbackImage } = require('../../utils/image');
const {
  getAvatarColor,
  getAvatarChar,
  formatDateTime,
  generateId,
} = require('../../utils/format');

const CATEGORIES = ['功能建议', '发现问题', '界面体验', '其他'];

Page({
  data: {
    categories: CATEGORIES,
    selectedCategory: '功能建议',
    content: '',
    localImages: [], // [{ path }]
    submitting: false,
    submitStage: '提交中...',
    loading: true,
    list: [],
    member: null,
  },

  async onLoad() {
    const app = getApp();
    let member = app.globalData.member;
    if (!member) {
      member = await app.syncMember();
    }
    this.setData({ member });
    this.loadList();
  },

  async onPullDownRefresh() {
    await this.loadList();
    wx.stopPullDownRefresh();
  },

  async loadList() {
    try {
      const memberId = this.data.member ? this.data.member._id : '';
      const res = await callCloud('feedback', {
        action: 'list',
        memberId,
      });
      const raw = (res && res.list) || [];
      const list = raw.map((item) => {
        const nick = item.nickname || '家人';
        return {
          ...item,
          nickname: nick,
          avatarColor: getAvatarColor(nick),
          avatarChar: getAvatarChar(nick),
          timeText: formatDateTime(item.createdAt),
        };
      });
      this.setData({ list });
    } catch (err) {
      wx.showToast({ title: err.message || '加载意见失败', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  onSelectCategory(e) {
    if (this.data.submitting) return;
    const cat = e.currentTarget.dataset.cat;
    if (cat) this.setData({ selectedCategory: cat });
  },

  onContentInput(e) {
    this.setData({ content: e.detail.value });
  },

  onChooseImages() {
    if (this.data.submitting) return;
    const remain = 3 - this.data.localImages.length;
    if (remain <= 0) {
      wx.showToast({ title: '最多附带 3 张截图', icon: 'none' });
      return;
    }

    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed', 'original'],
      success: (res) => {
        const tempFiles = res.tempFiles || [];
        const added = tempFiles.map((f) => ({ path: f.tempFilePath }));
        if (added.length > 0) {
          this.setData({
            localImages: [...this.data.localImages, ...added].slice(0, 3),
          });
        }
      },
    });
  },

  onRemoveImage(e) {
    if (this.data.submitting) return;
    const idx = Number(e.currentTarget.dataset.index);
    const next = this.data.localImages.filter((_, i) => i !== idx);
    this.setData({ localImages: next });
  },

  onPreviewLocal(e) {
    const src = e.currentTarget.dataset.src;
    const urls = this.data.localImages.map((i) => i.path);
    wx.previewImage({ current: src, urls });
  },

  async onPreviewCloudImages(e) {
    const fid = e.currentTarget.dataset.fid;
    const list = e.currentTarget.dataset.list || [];
    if (!fid || list.length === 0) return;

    try {
      const urlMap = await getTempUrls(list);
      const urls = list.map((id) => urlMap[id] || id).filter(Boolean);
      const current = urlMap[fid] || fid;
      wx.previewImage({ current, urls });
    } catch (err) {
      wx.previewImage({ current: fid, urls: list });
    }
  },

  async onSubmit() {
    if (this.data.submitting) return;
    const text = (this.data.content || '').trim();
    if (!text) {
      wx.showToast({ title: '请先写下你的意见内容', icon: 'none' });
      return;
    }

    this.setData({
      submitting: true,
      submitStage: this.data.localImages.length > 0 ? '上传截图中...' : '提交中...',
    });

    const cleanups = [];
    try {
      const imageFileIds = [];
      const bucketPrefix = config.STORAGE_BUCKET ? `${config.STORAGE_BUCKET}/` : '';

      for (let i = 0; i < this.data.localImages.length; i++) {
        const img = this.data.localImages[i];
        const prepared = await prepareFeedbackImage(img.path);
        cleanups.push(prepared.cleanup);
        const cloudPath = `${bucketPrefix}feedback/${generateId()}.jpg`;
        const fileId = await uploadToCloud(cloudPath, prepared.path);
        imageFileIds.push(fileId);
      }

      this.setData({ submitStage: '保存意见中...' });

      const member = this.data.member;
      await callCloud('feedback', {
        action: 'create',
        category: this.data.selectedCategory,
        content: text,
        imageFileIds,
        memberId: member ? member._id : '',
        nickname: member ? member.nickname : '',
      });

      this.setData({
        content: '',
        localImages: [],
      });
      wx.showToast({ title: '意见已提交，谢谢！', icon: 'success' });
      await this.loadList();
    } catch (err) {
      wx.showToast({ title: err.message || '提交失败，请重试', icon: 'none' });
    } finally {
      for (const fn of cleanups) {
        try {
          fn();
        } catch (e) {
          // ignore
        }
      }
      this.setData({ submitting: false, submitStage: '提交中...' });
    }
  },

  onDeleteItem(e) {
    const feedbackId = e.currentTarget.dataset.id;
    if (!feedbackId) return;

    wx.showModal({
      title: '删除意见',
      content: '确定删除这条意见记录吗？',
      confirmColor: '#ef4444',
      success: async (res) => {
        if (!res.confirm) return;
        wx.showLoading({ title: '删除中...' });
        try {
          const memberId = this.data.member ? this.data.member._id : '';
          await callCloud('feedback', {
            action: 'delete',
            feedbackId,
            memberId,
          });
          wx.hideLoading();
          wx.showToast({ title: '已删除', icon: 'success' });
          this.loadList();
        } catch (err) {
          wx.hideLoading();
          wx.showToast({ title: err.message || '删除失败', icon: 'none' });
        }
      },
    });
  },
});
