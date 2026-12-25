const { callCloud } = require('../../utils/cloud');
const { getAvatarColor, getAvatarChar } = require('../../utils/format');

Page({
  data: {
    member: null,
    avatarColor: '#07c160',
    avatarChar: '家',
    albums: [],
    loading: true,
    showNicknameModal: false,
    nicknameMode: 'join',
    showCreateModal: false,
  },

  async onLoad() {
    const app = getApp();
    if (app.globalData.member) {
      this.applyMember(app.globalData.member);
      this.loadAlbums();
    }

    // 与云端 openid 核验身份
    const synced = await app.syncMember();
    if (synced) {
      this.applyMember(synced);
      this.loadAlbums();
    } else {
      this.setData({
        member: null,
        loading: false,
        showNicknameModal: true,
        nicknameMode: 'join',
      });
    }
  },

  onShow() {
    const app = getApp();
    if (app.globalData.needRefreshAlbums && this.data.member) {
      app.globalData.needRefreshAlbums = false;
      this.loadAlbums();
    }
  },

  async onPullDownRefresh() {
    await this.loadAlbums();
    wx.stopPullDownRefresh();
  },

  onShareAppMessage() {
    return {
      title: '邀请你加入我们的家庭相册，一起分享美好瞬间 📷',
      path: '/pages/index/index',
    };
  },

  applyMember(member) {
    this.setData({
      member,
      avatarColor: getAvatarColor(member.nickname),
      avatarChar: getAvatarChar(member.nickname),
      showNicknameModal: false,
    });
  },

  async loadAlbums() {
    try {
      const list = await callCloud('album', { action: 'list' });
      this.setData({ albums: list || [] });
    } catch (err) {
      wx.showToast({ title: err.message || '加载相册失败', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  onMemberReady(e) {
    const member = e.detail.member;
    this.applyMember(member);
    this.setData({ loading: true });
    this.loadAlbums();
  },

  onOpenEditNickname() {
    this.setData({
      nicknameMode: 'edit',
      showNicknameModal: true,
    });
  },

  onCloseNicknameModal() {
    if (this.data.nicknameMode === 'edit') {
      this.setData({ showNicknameModal: false });
    }
  },

  onOpenFeedback() {
    wx.navigateTo({ url: '/pages/feedback/feedback' });
  },

  onOpenCreate() {
    this.setData({ showCreateModal: true });
  },

  onCloseCreate() {
    this.setData({ showCreateModal: false });
  },

  onAlbumCreated() {
    this.setData({ showCreateModal: false });
    this.loadAlbums();
  },

  onOpenAlbum(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/album/album?id=${id}` });
  },
});
