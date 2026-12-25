const config = require('./config');

App({
  globalData: {
    member: null, // 当前登录的家庭成员 { _id, nickname, avatarColor, openid }
    needRefreshAlbums: false, // 返回首页时是否刷新相册列表
    needRefreshAlbumId: '', // 返回相册页时是否刷新对应相册
  },

  onLaunch() {
    if (!wx.cloud) {
      console.error('请使用 2.2.3 或以上的基础库以使用云能力');
      return;
    }

    const initOptions = { traceUser: true };
    if (config.CLOUD_ENV_ID) {
      initOptions.env = config.CLOUD_ENV_ID;
    }
    wx.cloud.init(initOptions);

    // 读取本地缓存的成员信息，加速首屏渲染，随后会与云端 openid 校验同步
    try {
      const cached = wx.getStorageSync('fam_album_member');
      if (cached && cached._id) {
        this.globalData.member = cached;
      }
    } catch (err) {
      console.warn('读取成员缓存失败:', err);
    }
  },

  /**
   * 同步当前微信用户的家庭成员身份
   */
  async syncMember() {
    try {
      const res = await wx.cloud.callFunction({
        name: 'member',
        data: { action: 'getCurrent' },
      });
      const result = res.result || {};
      if (result.success && result.data) {
        this.setMember(result.data);
        return result.data;
      }
      // 云端未绑定时清理旧缓存
      this.clearMember();
      return null;
    } catch (err) {
      console.error('同步成员信息失败:', err);
      return this.globalData.member;
    }
  },

  setMember(member) {
    this.globalData.member = member;
    try {
      wx.setStorageSync('fam_album_member', member);
    } catch (err) {
      console.warn('写入成员缓存失败:', err);
    }
  },

  clearMember() {
    this.globalData.member = null;
    try {
      wx.removeStorageSync('fam_album_member');
    } catch (err) {
      console.warn('清理成员缓存失败:', err);
    }
  },
});
