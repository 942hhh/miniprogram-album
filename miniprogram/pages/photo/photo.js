const { callCloud, getTempUrls } = require('../../utils/cloud');
const { formatFileSize, formatDateShort } = require('../../utils/format');

Page({
  data: {
    photoId: '',
    member: null,
    photo: null,
    liked: false,
    heartPop: false,
    comments: [],
    likedCommentIds: [],
    albumPreviewList: [],
    loading: true,
    showOriginal: false,
    hasSeparateOriginal: false,
    saving: false,
    uploadDateText: '',
    fileSizeText: '',
  },

  async onLoad(options) {
    const photoId = options.id || '';
    if (!photoId) {
      wx.navigateBack({ delta: 1 });
      return;
    }

    const app = getApp();
    let member = app.globalData.member;
    if (!member) {
      member = await app.syncMember();
    }

    this.setData({ photoId, member });
    this.loadPhotoDetail(photoId);
  },

  onShareAppMessage() {
    const photo = this.data.photo;
    return {
      title:
        (photo && photo.uploaderNickname
          ? `${photo.uploaderNickname} 分享了一张家庭照片 📷`
          : '分享给你一张家庭照片 📷'),
      path: `/pages/photo/photo?id=${this.data.photoId}`,
      imageUrl: (photo && (photo.displayFileId || photo.thumbFileId)) || undefined,
    };
  },

  async loadPhotoDetail(targetId) {
    try {
      const memberId = this.data.member ? this.data.member._id : '';
      const res = await callCloud('photo', {
        action: 'detail',
        photoId: targetId,
        memberId,
      });

      const photo = res.photo;
      const hasSeparateOriginal = !!(
        photo &&
        photo.originalFileId &&
        photo.displayFileId &&
        photo.originalFileId !== photo.displayFileId
      );

      this.setData({
        photoId: targetId,
        photo,
        liked: !!res.liked,
        comments: res.comments || [],
        likedCommentIds: res.likedCommentIds || [],
        albumPreviewList: res.albumPreviewList || [],
        showOriginal: false,
        hasSeparateOriginal,
        uploadDateText: formatDateShort(photo.createdAt),
        fileSizeText: formatFileSize(photo.fileSize),
      });
    } catch (err) {
      wx.showToast({ title: err.message || '加载失败', icon: 'none' });
      this.setData({ photo: null });
    } finally {
      this.setData({ loading: false });
    }
  },

  onImageLoad() {},

  onGoBack() {
    wx.navigateBack({ delta: 1 });
  },

  onViewOriginal() {
    this.setData({ showOriginal: true });
    wx.showToast({ title: '正在加载无损原图', icon: 'none' });
  },

  /**
   * 调起微信原生全屏图片预览（双指缩放 + 左右滑全相册）
   */
  async onPreviewFullscreen() {
    const photo = this.data.photo;
    if (!photo) return;

    const currentFileId = this.data.showOriginal
      ? photo.originalFileId
      : photo.displayFileId || photo.originalFileId;

    const list = this.data.albumPreviewList || [];
    const fileIds =
      list.length > 0
        ? list.map((item) =>
            item._id === photo._id ? currentFileId : item.displayFileId
          )
        : [currentFileId];

    try {
      // 转为临时 HTTPS URL 以 100% 兼容各版本 iOS/Android 微信
      const urlMap = await getTempUrls(fileIds);
      const urls = fileIds.map((id) => urlMap[id] || id).filter(Boolean);
      const current = urlMap[currentFileId] || currentFileId;

      wx.previewImage({
        current,
        urls,
      });
    } catch (err) {
      // 降级直接用 fileID 预览
      wx.previewImage({
        current: currentFileId,
        urls: fileIds,
      });
    }
  },

  /**
   * 一键保存原图到手机系统相册
   */
  async onSaveToAlbum() {
    const photo = this.data.photo;
    if (!photo || this.data.saving) return;

    this.setData({ saving: true });
    wx.showLoading({ title: '正在下载原图...' });

    try {
      const fileID = photo.originalFileId || photo.displayFileId;
      const downloadRes = await wx.cloud.downloadFile({ fileID });
      const tempPath = downloadRes.tempFilePath;

      await new Promise((resolve, reject) => {
        wx.saveImageToPhotosAlbum({
          filePath: tempPath,
          success: resolve,
          fail: reject,
        });
      });

      wx.hideLoading();
      wx.showToast({ title: '已保存到手机相册', icon: 'success' });
    } catch (err) {
      wx.hideLoading();
      const errMsg = (err && err.errMsg) || '';
      if (errMsg.includes('auth deny') || errMsg.includes('authorize')) {
        wx.showModal({
          title: '需要相册权限',
          content: '请允许小程序保存图片到手机相册，开启后即可一键保存原图。',
          confirmText: '去开启',
          success: (res) => {
            if (res.confirm) wx.openSetting();
          },
        });
      } else if (!errMsg.includes('cancel')) {
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      }
    } finally {
      this.setData({ saving: false });
    }
  },

  onPrevPhoto() {
    if (this.data.photo && this.data.photo.prevId) {
      this.loadPhotoDetail(this.data.photo.prevId);
    }
  },

  onNextPhoto() {
    if (this.data.photo && this.data.photo.nextId) {
      this.loadPhotoDetail(this.data.photo.nextId);
    }
  },

  /**
   * 照片点赞（乐观更新 + 心形弹跳）
   */
  async onTogglePhotoLike() {
    const photo = this.data.photo;
    const member = this.data.member;
    if (!photo) return;
    if (!member) {
      wx.showToast({ title: '请先回到首页设置称呼', icon: 'none' });
      return;
    }

    const wasLiked = this.data.liked;
    const prevCount = photo.likeCount || 0;
    const nextLiked = !wasLiked;
    const nextCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));

    this.setData({
      liked: nextLiked,
      'photo.likeCount': nextCount,
      heartPop: true,
    });
    setTimeout(() => this.setData({ heartPop: false }), 320);

    try {
      const res = await callCloud('interaction', {
        action: 'toggleLike',
        photoId: photo._id,
        memberId: member._id,
      });
      this.setData({
        liked: !!res.liked,
        'photo.likeCount': res.likeCount,
      });
      getApp().globalData.needRefreshAlbumId = photo.albumId;
    } catch (err) {
      // 失败回滚
      this.setData({
        liked: wasLiked,
        'photo.likeCount': prevCount,
      });
      wx.showToast({ title: '点赞失败', icon: 'none' });
    }
  },

  async onRefreshComments() {
    if (!this.data.photo) return;
    try {
      const memberId = this.data.member ? this.data.member._id : '';
      const res = await callCloud('interaction', {
        action: 'getComments',
        photoId: this.data.photo._id,
        memberId,
      });
      const comments = res.comments || [];
      const total = comments.reduce((s, c) => s + 1 + ((c.replies && c.replies.length) || 0), 0);
      this.setData({
        comments,
        likedCommentIds: res.likedCommentIds || [],
        'photo.commentCount': total,
      });
      getApp().globalData.needRefreshAlbumId = this.data.photo.albumId;
    } catch (err) {
      console.warn('刷新评论失败:', err);
    }
  },

  onDeletePhoto() {
    const photo = this.data.photo;
    if (!photo) return;
    wx.showModal({
      title: '删除照片',
      content: '确定要删除这张照片吗？此操作不可恢复。',
      confirmColor: '#ef4444',
      success: async (res) => {
        if (!res.confirm) return;
        wx.showLoading({ title: '删除中...' });
        try {
          await callCloud('photo', { action: 'delete', photoId: photo._id });
          wx.hideLoading();
          const app = getApp();
          app.globalData.needRefreshAlbums = true;
          app.globalData.needRefreshAlbumId = photo.albumId;
          wx.showToast({ title: '照片已删除', icon: 'success' });
          setTimeout(() => wx.navigateBack({ delta: 1 }), 600);
        } catch (err) {
          wx.hideLoading();
          wx.showToast({ title: err.message || '删除失败', icon: 'none' });
        }
      },
    });
  },
});
