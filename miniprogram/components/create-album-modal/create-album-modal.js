const { callCloud } = require('../../utils/cloud');

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    name: '',
    description: '',
    loading: false,
    error: '',
  },

  observers: {
    visible(val) {
      if (val) {
        this.setData({ name: '', description: '', error: '' });
      }
    },
  },

  methods: {
    noop() {},

    onClose() {
      if (this.data.loading) return;
      this.triggerEvent('close');
    },

    onNameInput(e) {
      this.setData({ name: e.detail.value, error: '' });
    },

    onDescInput(e) {
      this.setData({ description: e.detail.value });
    },

    async onSubmit() {
      if (this.data.loading) return;
      const name = (this.data.name || '').trim();
      if (!name) {
        this.setData({ error: '请输入相册名称' });
        return;
      }

      this.setData({ loading: true, error: '' });
      try {
        const app = getApp();
        const memberId = app.globalData.member ? app.globalData.member._id : '';
        const album = await callCloud('album', {
          action: 'create',
          name,
          description: (this.data.description || '').trim(),
          memberId,
        });
        wx.showToast({ title: '相册已创建', icon: 'success' });
        this.triggerEvent('created', { album });
      } catch (err) {
        this.setData({ error: err.message || '创建失败' });
      } finally {
        this.setData({ loading: false });
      }
    },
  },
});
