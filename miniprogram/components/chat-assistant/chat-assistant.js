const { callCloud } = require('../../utils/cloud');
const { formatTimeHM } = require('../../utils/format');

const QUICK_REPLIES = [
  '有哪些相册？',
  '谁上传的照片最多？',
  '一共有多少张照片？',
  '你能做什么？',
];

Component({
  properties: {
    memberId: {
      type: String,
      value: '',
    },
  },

  data: {
    open: false,
    messages: [],
    inputValue: '',
    loading: false,
    loadingHistory: false,
    scrollToView: '',
    quickReplies: QUICK_REPLIES,

    // 悬浮球位置
    fabX: 300,
    fabY: 480,
    dragging: false,
  },

  lifetimes: {
    attached() {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      this._winWidth = win.windowWidth || 375;
      this._winHeight = win.windowHeight || 667;
      this._fabSize = 46;

      // 默认停靠在右下角偏上，避开底部操作栏
      this.setData({
        fabX: this._winWidth - this._fabSize - 16,
        fabY: this._winHeight - 170,
      });
    },
  },

  methods: {
    noop() {},

    onFabTouchStart(e) {
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      this._startX = touch.clientX;
      this._startY = touch.clientY;
      this._origX = this.data.fabX;
      this._origY = this.data.fabY;
      this._dragDistance = 0;
      this._isDragging = false;
    },

    onFabTouchMove(e) {
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - this._startX;
      const dy = touch.clientY - this._startY;
      const dist = Math.hypot(dx, dy);
      this._dragDistance = Math.max(this._dragDistance || 0, dist);

      // 移动超过 10px 才认定为拖拽，防止轻点时的手指抖动误判
      if (this._dragDistance < 10) return;

      this._isDragging = true;
      const maxX = this._winWidth - this._fabSize - 8;
      const maxY = this._winHeight - this._fabSize - 24;
      const nextX = Math.max(8, Math.min(maxX, this._origX + dx));
      const nextY = Math.max(16, Math.min(maxY, this._origY + dy));

      this.setData({
        dragging: true,
        fabX: nextX,
        fabY: nextY,
      });
    },

    onFabTouchEnd() {
      // 未触发拖拽 → 视为点击，直接打开小智聊天面板
      if (!this._isDragging) {
        this.setData({ dragging: false });
        this.openChat();
        return;
      }

      // 拖拽结束 → 自动吸附到左侧或右侧边缘
      this._isDragging = false;
      const snapX =
        this.data.fabX + this._fabSize / 2 < this._winWidth / 2
          ? 14
          : this._winWidth - this._fabSize - 14;
      this.setData({
        dragging: false,
        fabX: snapX,
      });
    },

    onFabTap() {
      if (this._isDragging) return;
      this.openChat();
    },

    openChat() {
      const now = Date.now();
      if (this._lastOpenAt && now - this._lastOpenAt < 350) return;
      this._lastOpenAt = now;
      if (this.data.open) return;
      this.setData({ open: true });
      this.loadHistory();
    },

    onCloseChat() {
      this.setData({ open: false });
    },

    async loadHistory() {
      if (!this.data.memberId) return;
      this.setData({ loadingHistory: true });
      try {
        const list = await callCloud('chat', {
          action: 'history',
          memberId: this.data.memberId,
        });
        const formatted = (list || []).map((m) => ({
          ...m,
          timeText: formatTimeHM(m.createdAt),
        }));
        this.setData({ messages: formatted }, () => {
          this.scrollToBottom();
        });
      } catch (err) {
        console.warn('加载聊天历史失败:', err);
      } finally {
        this.setData({ loadingHistory: false });
      }
    },

    scrollToBottom() {
      this.setData({ scrollToView: '' }, () => {
        this.setData({ scrollToView: 'msg-bottom' });
      });
    },

    onInput(e) {
      this.setData({ inputValue: e.detail.value });
    },

    onQuickReply(e) {
      const text = e.currentTarget.dataset.text;
      if (text) this.sendMessage(text);
    },

    onSend() {
      this.sendMessage(this.data.inputValue);
    },

    async sendMessage(rawText) {
      const text = (rawText || '').trim();
      if (!text || this.data.loading) return;

      const userMsg = {
        _id: `tmp-${Date.now()}`,
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
        timeText: formatTimeHM(new Date().toISOString()),
      };

      this.setData(
        {
          inputValue: '',
          loading: true,
          messages: [...this.data.messages, userMsg],
        },
        () => this.scrollToBottom()
      );

      try {
        const reply = await callCloud('chat', {
          action: 'send',
          memberId: this.data.memberId,
          message: text,
        });

        const botMsg = {
          _id: reply._id || `bot-${Date.now()}`,
          role: 'assistant',
          content: reply.content,
          createdAt: reply.createdAt,
          timeText: formatTimeHM(reply.createdAt),
        };

        this.setData(
          {
            messages: [...this.data.messages, botMsg],
            loading: false,
          },
          () => this.scrollToBottom()
        );

        // AI 执行了增删改操作后，通知页面刷新
        const app = getApp();
        app.globalData.needRefreshAlbums = true;
        this.triggerEvent('actiondone');

        // 如果 AI 返回了导航指令（如打开或新建相册），自动跳转
        if (reply.action && reply.action.type === 'navigate' && reply.action.url) {
          setTimeout(() => {
            this.setData({ open: false });
            wx.navigateTo({ url: reply.action.url });
          }, 800);
        }
      } catch (err) {
        const errMsg = {
          _id: `err-${Date.now()}`,
          role: 'assistant',
          content: err.message || '抱歉，消息发送失败，请稍后重试。',
          createdAt: new Date().toISOString(),
          timeText: formatTimeHM(new Date().toISOString()),
        };
        this.setData(
          {
            messages: [...this.data.messages, errMsg],
            loading: false,
          },
          () => this.scrollToBottom()
        );
      }
    },
  },
});
