const { callCloud } = require('../../utils/cloud');

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
    mode: {
      type: String,
      value: 'join', // 'join' | 'edit'
    },
    initialNickname: {
      type: String,
      value: '',
    },
  },

  data: {
    nickname: '',
    loading: false,
    error: '',
  },

  observers: {
    visible(val) {
      if (val) {
        this.setData({
          nickname: this.data.initialNickname || '',
          error: '',
        });
      }
    },
  },

  methods: {
    noop() {},

    onInput(e) {
      this.setData({
        nickname: e.detail.value,
        error: '',
      });
    },

    onCancel() {
      if (this.data.loading) return;
      this.triggerEvent('close');
    },

    async onSubmit() {
      if (this.data.loading) return;
      const trimmed = (this.data.nickname || '').trim();
      if (!trimmed) {
        this.setData({ error: '请输入称呼' });
        return;
      }

      this.setData({ loading: true, error: '' });
      try {
        const action = this.data.mode === 'edit' ? 'updateNickname' : 'join';
        const member = await callCloud('member', { action, nickname: trimmed });

        const app = getApp();
        app.setMember(member);

        if (member.claimed) {
          wx.showToast({ title: '已找回历史身份', icon: 'success' });
        } else if (this.data.mode === 'edit') {
          wx.showToast({ title: '称呼已更新', icon: 'success' });
        }

        this.triggerEvent('success', { member });
      } catch (err) {
        this.setData({ error: err.message || '保存失败，请重试' });
      } finally {
        this.setData({ loading: false });
      }
    },
  },
});
