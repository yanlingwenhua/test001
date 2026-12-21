App({
  globalData: {
    updateReady: false,
    updateManager: null
  },

  onLaunch() {
    try {
      const logs = wx.getStorageSync("launchLogs") || [];
      logs.unshift(Date.now());
      wx.setStorageSync("launchLogs", logs.slice(0, 20));
    } catch (error) {
      console.warn("launch log storage failed:", error);
    }
    this.checkForUpdate();
  },

  // 监听新版本：下载完成后提示用户重启切换，不自动强切以免打断填报
  checkForUpdate() {
    if (!wx.getUpdateManager) return;
    const updateManager = wx.getUpdateManager();
    this.globalData.updateManager = updateManager;
    updateManager.onCheckForUpdate(res => {
      if (!res.hasUpdate) {
        this.globalData.updateReady = false;
      }
    });
    updateManager.onUpdateReady(() => {
      this.globalData.updateReady = true;
      wx.showModal({
        title: "新版本已就绪",
        content: "请重启小程序使用最新版本，未完成的填报请先截图记录。",
        confirmText: "立即重启",
        cancelText: "稍后",
        success: result => {
          if (result.confirm) updateManager.applyUpdate();
        }
      });
    });
    updateManager.onUpdateFailed(() => {
      this.globalData.updateReady = false;
      // 下载失败静默处理，等待下次冷启动由微信自动重试
    });
  },

  applyUpdate() {
    const { updateManager } = this.globalData;
    if (updateManager && this.globalData.updateReady) {
      updateManager.applyUpdate();
    }
  }
});
