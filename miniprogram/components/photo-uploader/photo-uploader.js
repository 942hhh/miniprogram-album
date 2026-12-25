const config = require('../../config');
const { callCloud, uploadToCloud, runWithConcurrency } = require('../../utils/cloud');
const { preparePhotoVariants } = require('../../utils/image');
const { formatFileSize, generateId } = require('../../utils/format');

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
    albumId: {
      type: String,
      value: '',
    },
  },

  data: {
    files: [],
    uploading: false,
    compactMode: true, // 默认开启高清省空间，帮家庭节省云存储
    doneCount: 0,
    pendingOrErrorCount: 0,
  },

  observers: {
    visible(val) {
      if (!val) {
        this.setData({
          files: [],
          uploading: false,
          doneCount: 0,
          pendingOrErrorCount: 0,
        });
      }
    },
  },

  methods: {
    noop() {},

    recalcCounts(files) {
      const doneCount = files.filter((f) => f.status === 'done').length;
      const pendingOrErrorCount = files.filter(
        (f) => f.status === 'pending' || f.status === 'error'
      ).length;
      this.setData({ files, doneCount, pendingOrErrorCount });
    },

    onClose() {
      if (this.data.uploading) {
        wx.showToast({ title: '正在上传中，请稍候', icon: 'none' });
        return;
      }
      this.triggerEvent('close');
    },

    onToggleCompact(e) {
      this.setData({ compactMode: !!e.detail.value });
    },

    onChoosePhotos() {
      if (this.data.uploading) return;
      wx.chooseMedia({
        count: 9,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        sizeType: ['original'],
        success: (res) => {
          const tempFiles = res.tempFiles || [];
          const added = [];
          for (const f of tempFiles) {
            if (f.size > config.MAX_FILE_SIZE) {
              wx.showToast({ title: '单张照片不能超过 20MB', icon: 'none' });
              continue;
            }
            added.push({
              id: generateId(),
              path: f.tempFilePath,
              size: f.size || 0,
              sizeText: f.size ? `(${formatFileSize(f.size)})` : '',
              status: 'pending',
              stage: '',
              errorMsg: '',
            });
          }
          if (added.length > 0) {
            this.recalcCounts([...this.data.files, ...added]);
          }
        },
      });
    },

    onRemoveOne(e) {
      if (this.data.uploading) return;
      const id = e.currentTarget.dataset.id;
      const next = this.data.files.filter((f) => f.id !== id);
      this.recalcCounts(next);
    },

    onClearAll() {
      if (this.data.uploading) return;
      this.recalcCounts([]);
    },

    updateFileItem(id, patch) {
      const next = this.data.files.map((f) => (f.id === id ? { ...f, ...patch } : f));
      this.recalcCounts(next);
    },

    /**
     * 上传单张照片：本地生成 400px 缩略图 + 1200px 展示图 -> 并发上传云存储 -> 写库
     */
    async uploadSingleFile(item) {
      const albumId = this.data.albumId;
      const photoKey = generateId();
      let variants = null;

      this.updateFileItem(item.id, {
        status: 'uploading',
        stage: '压缩处理中...',
        errorMsg: '',
      });

      try {
        variants = await preparePhotoVariants(item.path, this.data.compactMode);

        this.updateFileItem(item.id, { stage: '上传云端中...' });

        const bucketPrefix = config.STORAGE_BUCKET ? `${config.STORAGE_BUCKET}/` : '';
        const basePath = `${bucketPrefix}albums/${albumId}`;
        const originalCloudPath = `${basePath}/originals/${photoKey}.${variants.ext}`;
        const thumbCloudPath = `${basePath}/thumbnails/${photoKey}.jpg`;
        const displayCloudPath = `${basePath}/display/${photoKey}.jpg`;

        // 并发上传原图、缩略图、展示图
        const uploadTasks = [
          uploadToCloud(originalCloudPath, variants.originalPath),
          uploadToCloud(thumbCloudPath, variants.thumbPath),
        ];
        if (!variants.displaySameAsOriginal) {
          uploadTasks.push(uploadToCloud(displayCloudPath, variants.displayPath));
        }

        const results = await Promise.all(uploadTasks);
        const originalFileId = results[0];
        const thumbFileId = results[1];
        const displayFileId = variants.displaySameAsOriginal ? originalFileId : results[2];

        this.updateFileItem(item.id, { stage: '保存记录中...' });

        const app = getApp();
        const memberId = app.globalData.member ? app.globalData.member._id : '';

        await callCloud('photo', {
          action: 'create',
          albumId,
          memberId,
          originalFileId,
          displayFileId,
          thumbFileId,
          width: variants.width,
          height: variants.height,
          fileSize: variants.fileSize,
          contentType: variants.contentType,
          description: '',
        });

        this.updateFileItem(item.id, { status: 'done', stage: '', errorMsg: '' });
        return true;
      } catch (err) {
        this.updateFileItem(item.id, {
          status: 'error',
          stage: '',
          errorMsg: err.message || '上传失败',
        });
        return false;
      } finally {
        if (variants && variants.cleanup) {
          variants.cleanup();
        }
      }
    },

    async onUploadAll() {
      if (this.data.uploading) return;
      const targets = this.data.files.filter(
        (f) => f.status === 'pending' || f.status === 'error'
      );
      if (targets.length === 0) return;

      this.setData({ uploading: true });
      let successCount = 0;
      let failCount = 0;

      // 3 并发上传，大幅提速
      await runWithConcurrency(targets, config.UPLOAD_CONCURRENCY, async (item) => {
        const ok = await this.uploadSingleFile(item);
        if (ok) successCount++;
        else failCount++;
      });

      this.setData({ uploading: false });

      if (successCount > 0) {
        const app = getApp();
        app.globalData.needRefreshAlbums = true;
        this.triggerEvent('uploaded', { count: successCount });
      }

      if (failCount === 0) {
        wx.showToast({ title: `成功上传 ${successCount} 张`, icon: 'success' });
        setTimeout(() => {
          this.triggerEvent('close');
        }, 700);
      } else {
        wx.showToast({
          title: `成功 ${successCount} 张，失败 ${failCount} 张`,
          icon: 'none',
        });
      }
    },

    async onRetryOne(e) {
      if (this.data.uploading) return;
      const id = e.currentTarget.dataset.id;
      const target = this.data.files.find((f) => f.id === id);
      if (!target) return;

      this.setData({ uploading: true });
      const ok = await this.uploadSingleFile(target);
      this.setData({ uploading: false });

      if (ok) {
        const app = getApp();
        app.globalData.needRefreshAlbums = true;
        this.triggerEvent('uploaded', { count: 1 });
        wx.showToast({ title: '重试上传成功', icon: 'success' });

        // 若全部已上传完成则自动收起
        const remainFail = this.data.files.some((f) => f.status !== 'done');
        if (!remainFail) {
          setTimeout(() => {
            this.triggerEvent('close');
          }, 500);
        }
      }
    },
  },
});
