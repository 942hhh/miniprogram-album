const { callCloud } = require('../../utils/cloud');

const PAGE_SIZE = 30;

Page({
  data: {
    albumId: '',
    memberId: '',
    album: null,
    photos: [],
    loading: true,
    loadingMore: false,
    hasMore: false,
    nextSkip: 0,

    // 重命名
    renaming: false,
    renameInput: '',

    // 批量删除
    selectMode: false,
    selectedMap: {},
    selectedCount: 0,
    batchDeleting: false,

    // 上传弹窗
    showUploader: false,
  },

  async onLoad(options) {
    const albumId = options.id || '';
    if (!albumId) {
      wx.navigateBack({ delta: 1 });
      return;
    }

    const app = getApp();
    let member = app.globalData.member;
    if (!member) {
      member = await app.syncMember();
    }

    this.setData({
      albumId,
      memberId: member ? member._id : '',
    });

    this.reloadAll();
  },

  onShow() {
    const app = getApp();
    if (app.globalData.needRefreshAlbumId === this.data.albumId) {
      app.globalData.needRefreshAlbumId = '';
      this.reloadAll();
    }
  },

  async onPullDownRefresh() {
    await this.reloadAll();
    wx.stopPullDownRefresh();
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loadingMore) {
      this.loadMorePhotos();
    }
  },

  onShareAppMessage() {
    const album = this.data.album;
    const title = album ? `快来看看家庭相册「${album.name}」` : '分享给你一个家庭相册';
    return {
      title,
      path: `/pages/album/album?id=${this.data.albumId}`,
      imageUrl: (album && album.coverFileId) || undefined,
    };
  },

  async reloadAll() {
    try {
      const [album, photoPage] = await Promise.all([
        callCloud('album', { action: 'detail', albumId: this.data.albumId }),
        callCloud('photo', {
          action: 'list',
          albumId: this.data.albumId,
          skip: 0,
          pageSize: PAGE_SIZE,
        }),
      ]);

      if (album && album.name) {
        wx.setNavigationBarTitle({ title: album.name });
      }

      this.setData({
        album,
        photos: (photoPage && photoPage.photos) || [],
        hasMore: !!(photoPage && photoPage.hasMore),
        nextSkip: (photoPage && photoPage.nextSkip) || 0,
      });
    } catch (err) {
      wx.showToast({ title: err.message || '加载失败', icon: 'none' });
      if (String(err.message || '').includes('不存在')) {
        setTimeout(() => wx.navigateBack({ delta: 1 }), 1000);
      }
    } finally {
      this.setData({ loading: false });
    }
  },

  async loadMorePhotos() {
    this.setData({ loadingMore: true });
    try {
      const res = await callCloud('photo', {
        action: 'list',
        albumId: this.data.albumId,
        skip: this.data.nextSkip,
        pageSize: PAGE_SIZE,
      });
      this.setData({
        photos: [...this.data.photos, ...(res.photos || [])],
        hasMore: !!res.hasMore,
        nextSkip: res.nextSkip || this.data.nextSkip,
      });
    } catch (err) {
      wx.showToast({ title: '加载更多失败', icon: 'none' });
    } finally {
      this.setData({ loadingMore: false });
    }
  },

  // ---- 重命名相册 ----
  onStartRename() {
    if (this.data.selectMode || !this.data.album) return;
    this.setData({
      renaming: true,
      renameInput: this.data.album.name,
    });
  },

  onRenameInput(e) {
    this.setData({ renameInput: e.detail.value });
  },

  async onConfirmRename() {
    if (!this.data.renaming) return;
    const trimmed = (this.data.renameInput || '').trim();
    const oldName = this.data.album ? this.data.album.name : '';
    this.setData({ renaming: false });

    if (!trimmed || trimmed === oldName) return;

    try {
      await callCloud('album', {
        action: 'rename',
        albumId: this.data.albumId,
        name: trimmed,
      });
      this.setData({ 'album.name': trimmed });
      wx.setNavigationBarTitle({ title: trimmed });
      getApp().globalData.needRefreshAlbums = true;
      wx.showToast({ title: '已重命名', icon: 'success' });
    } catch (err) {
      wx.showToast({ title: err.message || '重命名失败', icon: 'none' });
    }
  },

  // ---- 删除整个相册 ----
  onDeleteAlbum() {
    const name = this.data.album ? this.data.album.name : '';
    wx.showModal({
      title: '删除相册',
      content: `确定要删除相册「${name}」及其所有照片吗？此操作不可恢复。`,
      confirmText: '删除相册',
      confirmColor: '#ef4444',
      success: async (res) => {
        if (!res.confirm) return;
        wx.showLoading({ title: '正在清理...' });
        try {
          await callCloud('album', {
            action: 'delete',
            albumId: this.data.albumId,
          });
          wx.hideLoading();
          getApp().globalData.needRefreshAlbums = true;
          wx.showToast({ title: '相册已删除', icon: 'success' });
          setTimeout(() => {
            wx.navigateBack({ delta: 1 });
          }, 600);
        } catch (err) {
          wx.hideLoading();
          wx.showToast({ title: err.message || '删除失败', icon: 'none' });
        }
      },
    });
  },

  // ---- 点击单张照片 / 多选切换 ----
  onTapPhoto(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;

    if (this.data.selectMode) {
      const selectedMap = { ...this.data.selectedMap };
      if (selectedMap[id]) {
        delete selectedMap[id];
      } else {
        selectedMap[id] = true;
      }
      this.setData({
        selectedMap,
        selectedCount: Object.keys(selectedMap).length,
      });
    } else {
      wx.navigateTo({ url: `/pages/photo/photo?id=${id}` });
    }
  },

  // ---- 单张快速删除 ----
  onDeleteSinglePhoto(e) {
    const photoId = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除照片',
      content: '确定要删除这张照片吗？此操作不可恢复。',
      confirmColor: '#ef4444',
      success: async (res) => {
        if (!res.confirm) return;
        wx.showLoading({ title: '删除中...' });
        try {
          await callCloud('photo', { action: 'delete', photoId });
          wx.hideLoading();
          getApp().globalData.needRefreshAlbums = true;
          wx.showToast({ title: '照片已删除', icon: 'success' });
          this.reloadAll();
        } catch (err) {
          wx.hideLoading();
          wx.showToast({ title: err.message || '删除失败', icon: 'none' });
        }
      },
    });
  },

  // ---- 批量删除模式 ----
  onToggleSelectMode() {
    this.setData({
      selectMode: !this.data.selectMode,
      selectedMap: {},
      selectedCount: 0,
    });
  },

  onToggleSelectAll() {
    if (this.data.selectedCount === this.data.photos.length) {
      this.setData({ selectedMap: {}, selectedCount: 0 });
    } else {
      const map = {};
      for (const p of this.data.photos) map[p._id] = true;
      this.setData({ selectedMap: map, selectedCount: this.data.photos.length });
    }
  },

  onBatchDelete() {
    const ids = Object.keys(this.data.selectedMap);
    if (ids.length === 0 || this.data.batchDeleting) return;

    wx.showModal({
      title: '批量删除照片',
      content: `确定要删除选中的 ${ids.length} 张照片吗？此操作不可恢复。`,
      confirmColor: '#ef4444',
      success: async (res) => {
        if (!res.confirm) return;
        this.setData({ batchDeleting: true });
        try {
          await callCloud('photo', {
            action: 'batchDelete',
            photoIds: ids,
          });
          getApp().globalData.needRefreshAlbums = true;
          wx.showToast({ title: `成功删除 ${ids.length} 张`, icon: 'success' });
          this.setData({
            selectMode: false,
            selectedMap: {},
            selectedCount: 0,
          });
          this.reloadAll();
        } catch (err) {
          wx.showToast({ title: err.message || '批量删除失败', icon: 'none' });
        } finally {
          this.setData({ batchDeleting: false });
        }
      },
    });
  },

  // ---- 上传弹窗 ----
  onOpenUploader() {
    this.setData({ showUploader: true });
  },

  onCloseUploader() {
    this.setData({ showUploader: false });
  },

  onPhotosUploaded() {
    this.reloadAll();
  },
});
