const { callCloud } = require('../../utils/cloud');
const { getAvatarColor, getAvatarChar, formatDateTime } = require('../../utils/format');

Component({
  properties: {
    photoId: {
      type: String,
      value: '',
    },
    comments: {
      type: Array,
      value: [],
    },
    likedCommentIds: {
      type: Array,
      value: [],
    },
    memberId: {
      type: String,
      value: '',
    },
    memberNickname: {
      type: String,
      value: '',
    },
  },

  data: {
    displayComments: [],
    totalCount: 0,
    expandedMap: {},
    likedMap: {},
    input: '',
    replyInput: '',
    replyTarget: null,
    submitting: false,
  },

  observers: {
    'comments, likedCommentIds, memberId, memberNickname'() {
      this.syncLikedMapFromProps();
      this.rebuildDisplay();
    },
  },

  methods: {
    syncLikedMapFromProps() {
      const map = {};
      const ids = this.data.likedCommentIds || [];
      for (const id of ids) {
        map[id] = true;
      }
      this.data.likedMap = map;
    },

    rebuildDisplay() {
      const raw = this.data.comments || [];
      const expandedMap = this.data.expandedMap || {};
      const likedMap = this.data.likedMap || {};
      const myId = this.data.memberId;
      const myName = this.data.memberNickname;

      let totalCount = 0;

      const displayComments = raw.map((c) => {
        const replies = (c.replies || []).map((r) => {
          const rNick = r.nickname || '匿名';
          return {
            ...r,
            nickname: rNick,
            avatarColor: getAvatarColor(rNick),
            avatarChar: getAvatarChar(rNick),
            timeText: formatDateTime(r.createdAt),
            isOwner: (myId && r.memberId === myId) || (myName && rNick === myName),
            liked: !!likedMap[r._id],
            likeCount: r.likeCount || 0,
          };
        });

        totalCount += 1 + replies.length;
        const expanded = !!expandedMap[c._id];
        const hasMoreReplies = replies.length > 3;
        const visibleReplies = hasMoreReplies && !expanded ? replies.slice(0, 3) : replies;
        const nick = c.nickname || '匿名';

        return {
          ...c,
          nickname: nick,
          avatarColor: getAvatarColor(nick),
          avatarChar: getAvatarChar(nick),
          timeText: formatDateTime(c.createdAt),
          isOwner: (myId && c.memberId === myId) || (myName && nick === myName),
          liked: !!likedMap[c._id],
          likeCount: c.likeCount || 0,
          replies,
          expanded,
          hasMoreReplies,
          visibleReplies,
        };
      });

      this.setData({ displayComments, totalCount });
    },

    onMainInput(e) {
      this.setData({ input: e.detail.value });
    },

    onReplyInput(e) {
      this.setData({ replyInput: e.detail.value });
    },

    onStartReply(e) {
      const { id, nickname } = e.currentTarget.dataset;
      this.setData({
        replyTarget: { commentId: id, nickname },
        replyInput: '',
      });
    },

    onCancelReply() {
      this.setData({ replyTarget: null, replyInput: '' });
    },

    onToggleExpand(e) {
      const id = e.currentTarget.dataset.id;
      const expandedMap = { ...this.data.expandedMap };
      expandedMap[id] = !expandedMap[id];
      this.data.expandedMap = expandedMap;
      this.rebuildDisplay();
    },

    async submitComment(parentId, content) {
      const text = (content || '').trim();
      if (!text || this.data.submitting) return;
      if (!this.data.memberId) {
        wx.showToast({ title: '请先设置称呼加入相册', icon: 'none' });
        return;
      }

      this.setData({ submitting: true });
      try {
        await callCloud('interaction', {
          action: 'addComment',
          photoId: this.data.photoId,
          memberId: this.data.memberId,
          parentId: parentId || null,
          content: text,
        });

        if (parentId) {
          this.data.expandedMap[parentId] = true;
          this.setData({ replyInput: '', replyTarget: null });
        } else {
          this.setData({ input: '' });
        }

        wx.showToast({ title: '评论成功', icon: 'success' });
        this.triggerEvent('refresh');
      } catch (err) {
        wx.showToast({ title: err.message || '评论失败', icon: 'none' });
      } finally {
        this.setData({ submitting: false });
      }
    },

    onSendMain() {
      this.submitComment(null, this.data.input);
    },

    onSendReply() {
      if (!this.data.replyTarget) return;
      this.submitComment(this.data.replyTarget.commentId, this.data.replyInput);
    },

    onDeleteComment(e) {
      const commentId = e.currentTarget.dataset.id;
      wx.showModal({
        title: '删除评论',
        content: '确定删除这条评论吗？（若含回复将一并删除）',
        confirmColor: '#ef4444',
        success: async (res) => {
          if (!res.confirm) return;
          try {
            await callCloud('interaction', {
              action: 'deleteComment',
              commentId,
            });
            wx.showToast({ title: '已删除', icon: 'success' });
            this.triggerEvent('refresh');
          } catch (err) {
            wx.showToast({ title: err.message || '删除失败', icon: 'none' });
          }
        },
      });
    },

    async onToggleCommentLike(e) {
      const commentId = e.currentTarget.dataset.id;
      if (!this.data.memberId) {
        wx.showToast({ title: '请先加入家庭相册', icon: 'none' });
        return;
      }

      // 乐观更新本地红心和计数
      const wasLiked = !!this.data.likedMap[commentId];
      this.data.likedMap[commentId] = !wasLiked;

      const patchLikeCount = (list, delta) =>
        list.map((c) => {
          const nextC =
            c._id === commentId
              ? { ...c, likeCount: Math.max(0, (c.likeCount || 0) + delta) }
              : c;
          if (nextC.replies && nextC.replies.length > 0) {
            return {
              ...nextC,
              replies: nextC.replies.map((r) =>
                r._id === commentId
                  ? { ...r, likeCount: Math.max(0, (r.likeCount || 0) + delta) }
                  : r
              ),
            };
          }
          return nextC;
        });

      const optimisticComments = patchLikeCount(this.data.comments || [], wasLiked ? -1 : 1);
      this.data.comments = optimisticComments;
      this.rebuildDisplay();

      try {
        await callCloud('interaction', {
          action: 'toggleLike',
          commentId,
          memberId: this.data.memberId,
        });
        this.triggerEvent('refresh');
      } catch (err) {
        // 失败回滚
        this.data.likedMap[commentId] = wasLiked;
        this.data.comments = patchLikeCount(this.data.comments || [], wasLiked ? 1 : -1);
        this.rebuildDisplay();
        wx.showToast({ title: '操作失败', icon: 'none' });
      }
    },
  },
});
