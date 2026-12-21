const { ORG, ROUTES, WORKS_CLEAR, WORKS_REINFORCE, PATROLS, WORKSHOP_ROUTE_RANGES } = require("../../utils/data");
const { makeZip } = require("../../utils/zip");

const routeNames = Object.keys(ROUTES);
const LINE_STEPS = ["workshop", "district", "route", "startPhoto", "startKm", "endPhoto", "endKm", "kmPhotos", "workPhotos"];
const AFTER_STEPS = ["vehicleCount", "vehicleOver100Km", "vehicleStartPhoto", "vehicleStartKm", "vehicleEndPhoto", "vehicleEndKm", "clear", "reinforce", "patrolStatus", "patrolAbnormal", "people", "preview"];
// 单张照片体积上限：超过该值无法写入任何分包，直接阻断并提示用户删除
const ZIP_PART_LIMIT = 8 * 1024 * 1024;
// 工作包分包阈值：预估 ZIP 总大小超过该值时拆分为多个分包，每个分包控制在该值以内
const ZIP_SPLIT_THRESHOLD = 190 * 1024 * 1024;
// 照片压缩参数（分级策略）：工作照片短边限制 960px 控制体积；
// 公里标/里程表等数字辨识类照片短边限制 2000px，保证审查人员能看清数字
const PHOTO_SHORT_EDGE_LIMIT = 960;
const PHOTO_HD_SHORT_EDGE_LIMIT = 2000;
// 按用途分级的短边上限（未列出的组用 PHOTO_SHORT_EDGE_LIMIT）
const PHOTO_SHORT_EDGE_BY_GROUP = { start: PHOTO_HD_SHORT_EDGE_LIMIT, end: PHOTO_HD_SHORT_EDGE_LIMIT, km: PHOTO_HD_SHORT_EDGE_LIMIT, vehicleStart: PHOTO_HD_SHORT_EDGE_LIMIT, vehicleEnd: PHOTO_HD_SHORT_EDGE_LIMIT };
// 不同用途的照片质量系数：数字识别类照片需要清晰，工作照片可适当降低
const PHOTO_QUALITY = { start: 85, end: 85, km: 85, work: 70, vehicleStart: 85, vehicleEnd: 85, default: 80 };
// 本地压缩并发数，避免低端机 OOM
const PHOTO_COMPRESS_CONCURRENCY = 2;
// 按分辨率动态设置压缩超时（毫秒）
const PHOTO_COMPRESS_TIMEOUT = { small: 5000, medium: 8000, large: 15000 };
// 压缩失败比例超过该阈值时给出弱提示
const PHOTO_FAILURE_TOAST_THRESHOLD = 0.3;
// 单张照片处理总看门狗（毫秒）：任何环节 hang 都按失败放行，杜绝整体卡死
const PHOTO_TASK_WATCHDOG = 45000;
// wx.getImageInfo 超时（毫秒）：部分机型对异常 EXIF 图片会 hang
const PHOTO_IMAGEINFO_TIMEOUT = 10000;
// canvas 兜底压缩超时（毫秒）：部分安卓 WebView 的 image.onload/onerror 可能都不触发
const PHOTO_CANVAS_TIMEOUT = 15000;
// 照片指纹采样字节数：头/尾各采样 32KB，替代旧版全量读取
const PHOTO_FINGERPRINT_CHUNK = 32768;
const VEHICLE_DISTANCE_NOT_OVER_100_MESSAGE = "合计行驶里程未超100km，请检查照片或重新填写终止里程。";

// canvas 兜底压缩全局互斥锁：页面只有一个 #compressCanvas，并发绘制会互相重置画布导致 hang 或错图
let canvasLock = Promise.resolve();
const withCanvasLock = (fn) => {
  const run = canvasLock.then(fn, fn);
  canvasLock = run.then(() => {}, () => {});
  return run;
};
const STEP_META = {
  date: ["date", "请填写今日工作日期。", "选择实际作业日期"],
  lineCount: ["lineCount", "您今天工作了几条线路？", "请选择线路数量"],
  workshop: ["workshop", "第{n}条线路属于哪个车间？", "请选择车间"],
  district: ["district", "第{n}条线路属于哪个工区？", "请选择工区"],
  route: ["route", "第{n}条线路是哪一条线路？", "请选择线路名称"],
  startPhoto: ["photo", "请上传第{n}条线路的起始公里标照片。", "起始公里标照片限1张，必须清晰可见"],
  startKm: ["km", "请输入起始公里标照片中的公里数字。", "请对照下方照片填写，如 K123+456 或 123.456，也支持 TX/TS/DK 开头"],
  endPhoto: ["photo", "请上传第{n}条线路的终止公里标照片。", "终止公里标照片限1张，必须清晰可见"],
  endKm: ["km", "请输入终止公里标照片中的公里数字。", "请对照下方照片填写，如 K125+120 或 125.120，也支持 TX/TS/DK 开头"],
  kmPhotos: ["photo", "请批量上传第{n}条线路的其余公里标照片。", "起点和终点照片已在前面单独上传，此处请上传中途拍摄的公里标照片"],
  kmValue: ["kmValue", "请输入第{n}条线路第{m}张公里标照片的公里标数字。", "请对照下方照片填写，如 K123+456 或 123.456，也支持 TX/TS/DK 开头；该数字将用于命名这张照片"],
  workPhotos: ["photo", "请批量上传第{n}条线路的工作照片。", "请上传能反映现场工作情况的照片"],
  vehicleCount: ["vehicleCount", "今天使用了多少辆车？", "请选择车辆数"],
  vehicleOver100Km: ["vehicleOver100Km", "行驶里程是否超过100km？", "超过100km需上传起止里程照片并填写里程数；未超过无需填写"],
  vehicleStartPhoto: ["vehiclePhoto", "请上传起始行驶里程数照片。", "拍摄出车前的汽车里程表，限1张，照片不可与工作照片重复"],
  vehicleStartKm: ["vehicleKm", "请输入起始行驶里程数。", "请对照照片填写汽车里程表数字，只能输入非负整数"],
  vehicleEndPhoto: ["vehiclePhoto", "请上传终止行驶里程数照片。", "拍摄收车后的汽车里程表，限1张，照片不可与起始里程照片重复"],
  vehicleEndKm: ["vehicleKm", "请输入终止行驶里程数。", "请对照照片填写汽车里程表数字，只能输入非负整数"],
  clear: ["clear", "今天完成了哪些清除工作？", "选择项目并填写处数、面积；没做可在下方填写原因"],
  reinforce: ["reinforce", "今天完成了哪些压实加固工作？", "选择项目并填写处数、面积；没做可在下方填写原因"],
  patrolStatus: ["patrolStatus", "今天巡视发现了什么情况？", "请选择巡视正常或巡视异常"],
  patrolAbnormal: ["patrolAbnormal", "请选择今天发现的巡视异常。", "可多选；选择后必须填写发现处数"],
  people: ["people", "请填写今天的人员信息。", "领队姓名、作业人数、捡拾轻飘物为必填项"],
  preview: ["preview", "请确认以下汇报内容是否正确。", "确认无误后生成并发送工作包"]
};

const today = () => {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const safe = value => String(value || "未填写").replace(/[\\/:*?"<>|]/g, "_");
const emptyPhotos = () => ({ start: [], end: [], km: [], work: [] });
const emptyVehiclePhoto = () => ({ path: "", sourceFingerprint: "", fingerprint: "", km: "" });

function newLine() {
  return {
    workshopIndex: 0,
    districtIndex: 0,
    districtNames: ORG[0].d.map(item => item[0]),
    routeIndex: 0,
    startKm: "",
    endKm: "",
    startStation: "",
    endStation: "",
    section: "",
    distance: "",
    warning: "",
    photos: emptyPhotos()
  };
}

function normalizeKmText(value) {
  // 兼容中文输入法下的全角符号：全角加号、减号、小数点；同时过滤空格
  return String(value || "").replace(/＋/g, "+").replace(/－/g, "-").replace(/．/g, ".").replace(/\s/g, "");
}

function parseKm(value) {
  const text = normalizeKmText(value).trim().toUpperCase().replace(/\s/g, "");
  if (!text) return NaN;
  // 支持 K / TX / TS / DK 前缀，如 K123+456、TX123+456、DK123.456
  const stripped = text.replace(/^(TX|TS|DK|K)/, "");
  if (!stripped) return NaN;
  const match = stripped.match(/^(-?\d+)(?:\+(\d{1,3}))?$/);
  if (match) return Number(match[1]) + Number(match[2] || 0) / 1000;
  const number = Number(stripped);
  return Number.isFinite(number) ? number : NaN;
}

function getRouteRange(routeName, workshopName) {
  const stations = [...(ROUTES[routeName] || [])].sort((a, b) => a[1] - b[1]);
  if (!stations.length) return null;
  const range = WORKSHOP_ROUTE_RANGES[workshopName] && WORKSHOP_ROUTE_RANGES[workshopName][routeName];
  if (range && Array.isArray(range) && range.length >= 2) {
    return {
      rangeLow: Math.min(range[0], range[1]),
      rangeHigh: Math.max(range[0], range[1]),
      rangeSource: "workshop",
      stations
    };
  }
  return {
    rangeLow: stations[0][1],
    rangeHigh: stations[stations.length - 1][1],
    rangeSource: "route",
    stations
  };
}

function kmRangeCheck(routeName, km, workshopName) {
  const info = getRouteRange(routeName, workshopName);
  if (!info || !Number.isFinite(km)) return null;
  return { ...info, outOfRange: km < info.rangeLow || km > info.rangeHigh };
}

function sectionFor(routeName, startKm, endKm, workshopName) {
  const info = getRouteRange(routeName, workshopName);
  if (!info || !Number.isFinite(startKm) || !Number.isFinite(endKm)) return null;
  const { rangeLow, rangeHigh, rangeSource, stations } = info;
  const low = Math.min(startKm, endKm);
  const high = Math.max(startKm, endKm);
  let start = stations[0];
  let end = stations[stations.length - 1];
  stations.forEach(station => {
    if (station[1] <= low) start = station;
  });
  for (const station of stations) {
    if (station[1] >= high) {
      end = station;
      break;
    }
  }
  return {
    startStation: start[0],
    endStation: end[0],
    text: `${start[0]}—${end[0]}`,
    outside: low < rangeLow || high > rangeHigh,
    rangeSource
  };
}

Page({
  data: {
    stage: 0,
    screen: "date",
    stepKey: "date",
    question: "请填写今日工作日期。",
    tip: "选择实际作业日期",
    progressText: "第1步",
    progressPercent: 5,
    date: today(),
    lineCount: 1,
    lineOptions: ["1条线路", "2条线路", "3条线路", "4条线路", "5条线路"],
    workshopNames: ORG.map(item => item.w),
    routeNames,
    lines: [newLine()],
    currentLineIndex: 0,
    currentLine: newLine(),
    currentPhotoGroup: "",
    currentPhotos: [],
    referencePhoto: "",
    currentPhotoIndex: -1,
    currentKmValue: "",
    currentKmTotal: 0,
    clearWorks: WORKS_CLEAR.map(item => ({ id: item[0], name: item[1], hasArea: item[2], checked: false, count: "", area: "" })),
    reinforceWorks: WORKS_REINFORCE.map(item => ({ id: item[0], name: item[1], hasArea: item[2], checked: false, count: "", area: "" })),
    clearNote: "",
    reinforceNote: "",
    patrolStatus: "",
    patrolOptions: PATROLS.slice(1).map((name, index) => ({ name, value: String(index + 1), checked: false, count: "" })),
    patrolSelected: [],
    lightKg: "",
    peopleCount: 5,
    peopleOptions: ["1人", "2人", "3人", "4人", "5人", "6人"],
    vehicleCount: 1,
    vehicleOptions: ["0辆", "1辆"],
    vehicleOver100Km: "",
    vehicleOver100KmOptions: [
      { value: "over", name: "已超过" },
      { value: "under", name: "未超过" }
    ],
    leader: "",
    vehicleStartPhoto: emptyVehiclePhoto(),
    vehicleEndPhoto: emptyVehiclePhoto(),
    vehicleDistanceValue: "",
    previewText: "",
    confirmed: false,
    building: false,
    isPC: false,
    showVersionModal: false,
    versionInfo: { version: "v0.2.9", releaseTime: "2026-12-10 10:51:58" },
    updateStatusText: "点击检查",
    updateHint: "",
    navBarHeight: 44,
    statusBarHeight: 20,
    navTitleLeft: 0,
    navTitleRight: 0,
    showNavVersion: false,
    inputFocused: true,
    showDeleteConfirm: false,
    showDuplicateDialog: false,
    showDuplicateReview: false,
    duplicatePair: [],
    duplicateKeepIndex: 0
  },

  onLoad() {
    let platform = "";
    try {
      platform = (wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync()).platform || "";
    } catch (error) {}
    this.setData({ isPC: platform === "windows" || platform === "mac" });
    this.initNavBar();
    this.prepareStage(0);
  },

  onUnload() {
    this._isUnloaded = true;
  },

  initNavBar() {
    try {
      const windowInfo = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const menu = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      const statusBarHeight = windowInfo.statusBarHeight || 20;
      const menuHeight = menu && menu.height ? menu.height : 32;
      const menuTop = menu && menu.top ? menu.top : statusBarHeight + 6;
      const navBarHeight = (menuTop - statusBarHeight) * 2 + menuHeight;
      const menuWidth = menu && menu.width ? menu.width : 0;
      this.setData({ statusBarHeight, navBarHeight, navTitleLeft: menuWidth, navTitleRight: menuWidth, showNavVersion: (menuWidth || 0) > 64 });
    } catch (error) {}
  },

  onNavBarLongPress() {
    const app = getApp();
    this.setData({
      showVersionModal: true,
      updateStatusText: app.globalData.updateReady ? "可立即重启" : "点击检查",
      updateHint: app.globalData.updateReady ? "新版本已下载完成，点击下方按钮立即重启。" : ""
    });
  },

  onNavBarTap() {
    if (!this.data.isPC) return;
    const app = getApp();
    this.setData({
      showVersionModal: true,
      updateStatusText: app.globalData.updateReady ? "可立即重启" : "点击检查",
      updateHint: app.globalData.updateReady ? "新版本已下载完成，点击下方按钮立即重启。" : ""
    });
  },

  closeVersionModal() {
    this.setData({ showVersionModal: false });
  },

  onDialogTap() {},

  checkUpdateNow() {
    const app = getApp();
    if (app.globalData.updateReady) {
      wx.showModal({
        title: "重启更新",
        content: "新版本已准备好，是否立即重启小程序？未完成的填报请先截图记录。",
        confirmText: "立即重启",
        cancelText: "稍后",
        success: result => {
          if (result.confirm) app.applyUpdate();
        }
      });
      return;
    }
    this.setData({
      updateStatusText: "暂无可用更新",
      updateHint: "微信将在后台自动检测服务器更新。如刚刚发布，请关闭小程序后重新进入，或稍后再试。"
    });
  },

  // 步骤列表是动态的：每条线路的"其余公里标照片"有几张，就追加几个填写公里标数字的步骤
  buildSteps() {
    const steps = [{ key: "date", lineIndex: 0 }, { key: "lineCount", lineIndex: 0 }];
    this.data.lines.forEach((line, lineIndex) => {
      LINE_STEPS.forEach(key => {
        steps.push({ key, lineIndex });
        if (key === "kmPhotos") {
          line.photos.km.forEach((photo, photoIndex) => steps.push({ key: "kmValue", lineIndex, photoIndex }));
        }
      });
    });
    const lastLine = Math.max(0, this.data.lines.length - 1);
    AFTER_STEPS.forEach(key => steps.push({ key, lineIndex: lastLine }));
    return steps;
  },

  totalSteps() {
    return this.buildSteps().length;
  },

  keyForStage(stage) {
    return this.buildSteps()[stage] || {};
  },

  prepareStage(stage) {
    const total = this.totalSteps();
    const bounded = Math.max(0, Math.min(stage, total - 1));
    const { key, lineIndex, photoIndex } = this.keyForStage(bounded);
    const meta = STEP_META[key];
    const line = this.data.lines[lineIndex] || newLine();
    const photoGroups = { startPhoto: "start", endPhoto: "end", kmPhotos: "km", workPhotos: "work" };
    const group = photoGroups[key] || "";
    const vehiclePhotoPath = key === "vehicleStartKm" ? this.data.vehicleStartPhoto.path : key === "vehicleEndKm" ? this.data.vehicleEndPhoto.path : "";
    const referencePhoto = key === "startKm" ? line.photos.start[0]?.path || "" : key === "endKm" ? line.photos.end[0]?.path || "" : key === "kmValue" ? line.photos.km[photoIndex]?.path || "" : vehiclePhotoPath;
    const updates = {
      stage: bounded,
      stepKey: key,
      screen: meta[0],
      question: meta[1].replace("{n}", String(lineIndex + 1)).replace("{m}", String((photoIndex || 0) + 1)),
      tip: meta[2],
      currentLineIndex: lineIndex,
      currentLine: line,
      currentPhotoGroup: group,
      currentPhotos: group ? line.photos[group] : [],
      currentPhotoIndex: photoIndex == null ? -1 : photoIndex,
      currentKmValue: key === "kmValue" ? line.photos.km[photoIndex]?.km || "" : "",
      currentKmTotal: key === "kmValue" ? line.photos.km.length : 0,
      referencePhoto,
      inputFocused: key === "kmValue" || key === "startKm" || key === "endKm" || key === "vehicleStartKm" || key === "vehicleEndKm",
      progressText: `第${bounded + 1}步 / 共${total}步`,
      progressPercent: Math.round(((bounded + 1) / total) * 100)
   };
    if (key === "preview") updates.previewText = this.reportText();
    this.setData(updates);
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  onDateChange(event) {
    this.setData({ date: event.detail.value });
  },

  selectLineCount(event) {
    const count = Number(event.currentTarget.dataset.count);
    // 减少线路数且被丢弃的线路已有填写内容时，先二次确认，避免误触丢数据
    if (count < this.data.lines.length) {
      const dropped = this.data.lines.slice(count);
      const hasData = dropped.some(line =>
        line.startKm || line.endKm
        || line.photos.start.length || line.photos.end.length
        || line.photos.km.length || line.photos.work.length
      );
      if (hasData) {
        wx.showModal({
          title: "减少线路数量",
          content: `减少后第${count + 1}条及之后线路已填写的信息和照片将被清空，是否继续？`,
          confirmText: "继续",
          cancelText: "取消",
          success: (res) => {
            if (res.confirm) this.applyLineCount(count);
          }
        });
        return;
      }
    }
    this.applyLineCount(count);
  },

  applyLineCount(count) {
    const lines = this.data.lines.slice(0, count);
    while (lines.length < count) lines.push(newLine());
    this.setData({ lineCount: count, lines }, () => this.prepareStage(this.data.stage));
  },

  selectWorkshop(event) {
    const index = Number(event.detail.value);
    const lines = this.data.lines;
    const line = lines[this.data.currentLineIndex];
    line.workshopIndex = index;
    line.districtIndex = 0;
    line.districtNames = ORG[index].d.map(item => item[0]);
    this.calculateLine(line);
    this.setData({ lines, currentLine: line });
  },

  selectDistrict(event) {
    const index = Number(event.detail.value);
    const lines = this.data.lines;
    lines[this.data.currentLineIndex].districtIndex = index;
    this.setData({ lines, currentLine: lines[this.data.currentLineIndex] });
  },

  selectRoute(event) {
    const index = Number(event.detail.value);
    const lines = this.data.lines;
    const line = lines[this.data.currentLineIndex];
    line.routeIndex = index;
    line.startKm = "";
    line.endKm = "";
    line.section = "";
    line.distance = "";
    this.setData({ lines, currentLine: line });
  },

  onKmInput(event) {
    const field = this.data.stepKey === "startKm" ? "startKm" : "endKm";
    const lines = this.data.lines;
    const line = lines[this.data.currentLineIndex];
    line[field] = normalizeKmText(event.detail.value);
    this.calculateLine(line);
    this.setData({ lines, currentLine: line });
  },

  onKmValueInput(event) {
    const lines = this.data.lines;
    const line = lines[this.data.currentLineIndex];
    const photo = line && line.photos.km[this.data.currentPhotoIndex];
    if (!photo) return;
    photo.km = normalizeKmText(event.detail.value);
    this.setData({ lines, currentLine: line, currentKmValue: photo.km });
  },

  calculateLine(line) {
    const start = parseKm(line.startKm);
    const end = parseKm(line.endKm);
    const workshopName = ORG[line.workshopIndex] && ORG[line.workshopIndex].w || "";
    const routeName = routeNames[line.routeIndex] || routeNames[0];

    const reset = () => {
      line.section = "";
      line.distance = "";
      line.warning = "";
      line.rangeSource = "";
      line.outOfRange = false;
      line.startStation = "";
      line.endStation = "";
    };

    if (!Number.isFinite(start) && !Number.isFinite(end)) { reset(); return; }

    if (Number.isFinite(start) && Number.isFinite(end)) {
      const section = sectionFor(routeName, start, end, workshopName);
      if (!section) { reset(); return; }
      const distance = Math.abs(end - start);
      line.startStation = section.startStation;
      line.endStation = section.endStation;
      line.section = section.text;
      line.distance = distance.toFixed(3);
      line.rangeSource = section.rangeSource;
      line.outOfRange = section.outside;
      line.warning = [
        end < start ? "终止公里标小于起始公里标，请确认方向。" : "",
        section.outside ? (section.rangeSource === "workshop" ? "公里标超出车间管辖范围，请核对。" : "公里标超出线路已知范围，请核对。") : "",
        distance >= 30 ? "工作里程大于或等于30公里。" : ""
      ].filter(Boolean).join(" ");
      return;
    }

    const km = Number.isFinite(start) ? start : end;
    const check = kmRangeCheck(routeName, km, workshopName);
    if (!check) { reset(); return; }

    line.rangeSource = check.rangeSource;
    line.outOfRange = check.outOfRange;
    line.startStation = "";
    line.endStation = "";
    line.section = "";
    line.distance = "";
    line.warning = check.outOfRange
      ? (check.rangeSource === "workshop" ? "公里标超出车间管辖范围，请核对。" : "公里标超出线路已知范围，请核对。")
      : "";
  },

  async choosePhotos() {
    const group = this.data.currentPhotoGroup;
    const endpoint = group === "start" || group === "end";
    this.pickPhotos({
      count: endpoint ? 1 : 9,
      targetLineIndex: endpoint ? this.data.currentLineIndex : -1,
      targetGroup: group || "",
      onResult: (valid, duplicatePlaces) => {
        const groupNames = { start: "起始公里标照片", end: "终止公里标照片", km: "其余公里标照片", work: "工作照片" };
        const lines = this.data.lines;
        const line = lines[this.data.currentLineIndex];
        line.photos[group] = endpoint ? valid.slice(0, 1) : line.photos[group].concat(valid);
        this.setData({ lines, currentLine: line, currentPhotos: line.photos[group] });
        if (duplicatePlaces.length) {
          wx.showModal({
            title: "发现重复照片",
            content: `所选照片已经存在于${duplicatePlaces.join("、")}中，重复照片未被添加。公里标照片与工作照片也不能重复使用。`,
            showCancel: false
          });
        }
      }
    });
  },

  // 通用工具：Promise 超时包装（finally 清除定时器，防止批量处理时大量挂起定时器堆积）
  withTimeout(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })
    ]).finally(() => clearTimeout(timer));
  },

  // “处理照片”loading 封装：show/hide 严格 1:1 配对。
  // 旧版每张照片完成都调一次 wx.showLoading，hideLoading 只调一次，
  // 部分机型/微信版本计数错乱导致流程走完但遮罩关不掉（界面定格最后一帧进度）。
  showProcessingLoading(title) {
    if (this._processingLoading) return;
    this._processingLoading = true;
    wx.showLoading({ title, mask: true });
  },

  updateProcessingLoading(title) {
    if (!this._processingLoading) return;
    wx.showLoading({ title, mask: true });
  },

  hideProcessingLoading() {
    if (!this._processingLoading) return;
    this._processingLoading = false;
    wx.hideLoading();
    // 兜底：个别机型 hideLoading 偶发失效，延时再 hide 一次；
    // 若期间已有新 loading 激活（标志位为 true）则不误伤；页面已卸载则不执行
    setTimeout(() => {
      if (this._isUnloaded) return;
      if (!this._processingLoading) wx.hideLoading();
    }, 300);
  },

  // 通用工具：限制并发执行异步任务
  async runWithConcurrency(tasks, limit) {
    const results = new Array(tasks.length);
    let running = 0;
    let index = 0;
    let completed = 0;

    return new Promise((resolve) => {
      function next() {
        if (completed >= tasks.length) return resolve(results);
        if (running >= limit || index >= tasks.length) return;
        const currentIndex = index++;
        running++;
        tasks[currentIndex]()
          .then(result => { results[currentIndex] = result; })
          .catch(error => { results[currentIndex] = error; })
          .finally(() => { running--; completed++; next(); });
        next();
      }
      next();
    });
  },

  // 单张照片压缩处理：优先用 wx.compressImage（手机端效果好），失败或无效时回退 canvas 压缩（PC 端必需）
  async compressPhoto(tempPath, group) {
    let info;
    try {
      info = await this.withTimeout(wx.getImageInfo({ src: tempPath }), PHOTO_IMAGEINFO_TIMEOUT);
    } catch (error) {
      console.error("[compressPhoto] getImageInfo failed, use original:", tempPath, error);
      return { path: tempPath, compressed: false, failed: true };
    }

    // 按用途分级：公里标/里程表等数字辨识类照片用更高的短边上限
    const limit = PHOTO_SHORT_EDGE_BY_GROUP[group] || PHOTO_SHORT_EDGE_LIMIT;
    const shortEdge = Math.min(info.width, info.height);
    if (shortEdge <= limit) {
      return { path: tempPath, compressed: false };
    }

    const quality = PHOTO_QUALITY[group] || PHOTO_QUALITY.default;
    const pixels = info.width * info.height;
    const timeoutMs = pixels > 8000000 ? PHOTO_COMPRESS_TIMEOUT.large : pixels > 3000000 ? PHOTO_COMPRESS_TIMEOUT.medium : PHOTO_COMPRESS_TIMEOUT.small;

    // 第 1 步：尝试微信原生压缩（手机端通常成功）
    try {
      const isPortrait = info.height > info.width;
      const compressParam = isPortrait
        ? { compressedWidth: limit }
        : { compressedHeight: limit };
      const compressed = await this.withTimeout(
        wx.compressImage({ src: tempPath, quality, ...compressParam }),
        timeoutMs
      );
      // 校验：个别平台 compressImage 会“假成功”但尺寸没变，此时继续 canvas 兜底
      const compressedInfo = await this.withTimeout(wx.getImageInfo({ src: compressed.tempFilePath }), PHOTO_IMAGEINFO_TIMEOUT);
      if (Math.min(compressedInfo.width, compressedInfo.height) <= limit) {
        return { path: compressed.tempFilePath, compressed: true };
      }
      console.warn("[compressPhoto] compressImage size invalid, fallback to canvas:", tempPath);
    } catch (error) {
      console.warn("[compressPhoto] compressImage failed, fallback to canvas:", tempPath, error);
    }

    // 第 2 步：canvas 兜底（主要用于 PC 端）；全局互斥，避免并发任务共用同一画布互相重置
    try {
      const canvasPath = await withCanvasLock(() => this.compressPhotoByCanvas(tempPath, info, quality, limit));
      if (canvasPath) return { path: canvasPath, compressed: true };
    } catch (error) {
      console.error("[compressPhoto] canvas fallback failed:", tempPath, error);
    }

    // 第 3 步：兜底原图
    console.error("[compressPhoto] all fallback failed, use original:", tempPath);
    return { path: tempPath, compressed: false, failed: true };
  },

  // canvas 压缩兜底：等比缩放至短边 limit px（按用途分级），输出 JPG。
  // 全回调超时保护：部分安卓 WebView 上 image.onload/onerror、canvasToTempFilePath 回调都可能不触发，
  // 旧版无超时会导致 Promise 永久 pending，整批照片卡死在“处理照片中”。
  compressPhotoByCanvas(src, info, quality, limit) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(reject, new Error("canvas compress timeout")), PHOTO_CANVAS_TIMEOUT);
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const query = wx.createSelectorQuery();
      query.select("#compressCanvas").fields({ node: true, size: true }).exec((res) => {
        if (settled) return;
        if (!res || !res[0] || !res[0].node) return finish(reject, new Error("canvas node not found"));
        const canvas = res[0].node;
        const ctx = canvas.getContext("2d");
        const ratio = limit / Math.min(info.width, info.height);
        const destWidth = Math.round(info.width * ratio);
        const destHeight = Math.round(info.height * ratio);
        canvas.width = destWidth;
        canvas.height = destHeight;
        const image = canvas.createImage();
        image.onload = () => {
          if (settled) return;
          ctx.clearRect(0, 0, destWidth, destHeight);
          ctx.drawImage(image, 0, 0, destWidth, destHeight);
          wx.canvasToTempFilePath({
            canvas,
            destWidth,
            destHeight,
            fileType: "jpg",
            quality: quality / 100,
            success: (temp) => finish(resolve, temp.tempFilePath),
            fail: (err) => finish(reject, err)
          });
        };
        image.onerror = (err) => finish(reject, err || new Error("canvas image load failed"));
        image.src = src;
      });
    });
  },

  // 通用选图：count 最多选几张；targetLineIndex/targetGroup 用于排除同组重复（-1/-"" 表示不针对单组）
  async pickPhotos({ count, targetLineIndex, targetGroup, onResult }) {
    try {
      const result = await wx.chooseMedia({
        count,
        mediaType: ["image"],
        sourceType: ["album", "camera"],
        // 所有照片统一走 original，保存来源文件指纹；用途压缩统一交给 compressPhoto。
        sizeType: ["original"]
      });

      this.showProcessingLoading("处理照片中");

      const total = result.tempFiles.length;
      const pendingSourceFingerprints = new Set();
      let processedCount = 0;

      // 串行做重复检测，避免并发竞态（指纹为异步采样，低端机不再冻结主线程）。
      // 压缩前指纹与已存照片的来源指纹比较，避免不同用途的压缩参数绕过查重。
      const preChecked = [];
      for (const item of result.tempFiles) {
        let sourceFingerprint;
        try {
          sourceFingerprint = await this.photoFingerprint(item.tempFilePath);
        } catch (error) {
          // 单张指纹失败（如临时文件被系统清理）不应中断整批：退化为唯一指纹，仅失去该张的去重能力
          console.warn("[pickPhotos] fingerprint failed, skip dedup for:", item.tempFilePath, error);
          sourceFingerprint = `fallback-${Date.now()}-${preChecked.length}`;
        }
        const duplicate = this.findDuplicatePhoto({ sourceFingerprint }, targetLineIndex, targetGroup);
        if (duplicate || pendingSourceFingerprints.has(sourceFingerprint)) {
          preChecked.push({
            type: "duplicate",
            duplicateLine: duplicate ? duplicate.lineIndex + 1 : this.data.currentLineIndex + 1,
            duplicateGroup: duplicate ? duplicate.group : targetGroup
          });
        } else {
          pendingSourceFingerprints.add(sourceFingerprint);
          preChecked.push({ type: "photo", item, sourceFingerprint });
        }
      }

      // 压缩真实照片；单张看门狗：任何环节 hang 超时后按失败放行（用原图），杜绝整批卡死
      const tasks = preChecked.map((entry) => async () => {
        if (entry.type === "duplicate") return entry;

        const compressResult = await this.withTimeout(
          this.compressPhoto(entry.item.tempFilePath, targetGroup || "default"),
          PHOTO_TASK_WATCHDOG
        ).catch((error) => {
          console.warn("[pickPhotos] compress watchdog hit, use original:", entry.item.tempFilePath, error);
          return { path: entry.item.tempFilePath, compressed: false, failed: true };
        });

        processedCount++;
        this.updateProcessingLoading(`处理照片中（${processedCount}/${total}）`);

        // 压缩后指纹用于最终文件的二次查重；来源文件指纹同时保留，不参与用途压缩。
        let finalFingerprint;
        try {
          finalFingerprint = await this.photoFingerprint(compressResult.path);
        } catch (error) {
          console.warn("[pickPhotos] post-compress fingerprint failed, fallback to pre-compress:", compressResult.path, error);
          finalFingerprint = entry.sourceFingerprint;
        }

        return {
          type: "photo",
          path: compressResult.path,
          selected: false,
          sourceFingerprint: entry.sourceFingerprint,
          fingerprint: finalFingerprint,
          km: "",
          failed: compressResult.failed || false
        };
      });

      // 压缩并发 2
      const concurrency = PHOTO_COMPRESS_CONCURRENCY;
      const additions = await this.runWithConcurrency(tasks, concurrency);

      // 二次查重同时比较来源文件与最终文件指纹，并检查同批次的压缩结果。
      const seenCompressed = new Set();
      const finalAdditions = [];
      for (const entry of additions) {
        if (entry.type !== "photo") {
          finalAdditions.push(entry);
          continue;
        }
        const duplicate = this.findDuplicatePhoto({
          sourceFingerprint: entry.sourceFingerprint,
          fingerprint: entry.fingerprint
        }, targetLineIndex, targetGroup);
        if (duplicate || seenCompressed.has(entry.fingerprint)) {
          finalAdditions.push({
            type: "duplicate",
            duplicateLine: duplicate ? duplicate.lineIndex + 1 : this.data.currentLineIndex + 1,
            duplicateGroup: duplicate ? duplicate.group : targetGroup
          });
        } else {
          seenCompressed.add(entry.fingerprint);
          finalAdditions.push(entry);
        }
      }

      // 较多照片压缩失败时给出弱提示
      const actualFailed = finalAdditions.filter(item => item.type === "photo" && item.failed).length;
      if (actualFailed > 0 && actualFailed / total > PHOTO_FAILURE_TOAST_THRESHOLD) {
        wx.showToast({ title: "部分照片处理较慢，将使用原图打包", icon: "none" });
      }

      const valid = finalAdditions.filter(item => item.type === "photo").map(item => ({
        path: item.path,
        selected: item.selected,
        sourceFingerprint: item.sourceFingerprint,
        fingerprint: item.fingerprint,
        km: item.km
      }));
      const duplicatePlaces = [...new Set(finalAdditions.filter(item => item.type === "duplicate").map(item => {
        if (item.duplicateGroup === "vehicleStart" || item.duplicateGroup === "vehicleEnd") {
          return this.groupDisplayName(item.duplicateGroup);
        }
        return `第${item.duplicateLine}条线路的“${this.groupDisplayName(item.duplicateGroup)}”`;
      }))];
      onResult(valid, duplicatePlaces);
    } catch (error) {
      if (!String(error.errMsg || error).includes("cancel")) wx.showModal({ title: "照片读取失败", content: "请重新选择手机相册或相机照片。", showCancel: false });
    } finally {
      this.hideProcessingLoading();
    }
  },

  groupDisplayName(group) {
    const names = { start: "起始公里标照片", end: "终止公里标照片", km: "其余公里标照片", work: "工作照片", vehicleStart: "起始行驶里程数照片", vehicleEnd: "终止行驶里程数照片" };
    return names[group] || "其他照片";
  },

  // 上传/更换车辆里程照片：isStart=true 为起始，false 为终止
  chooseVehiclePhoto(event) {
    const isStart = event.currentTarget.dataset.start;
    const field = isStart ? "vehicleStartPhoto" : "vehicleEndPhoto";
    const otherField = isStart ? "vehicleEndPhoto" : "vehicleStartPhoto";
    this.pickPhotos({
      count: 1,
      targetLineIndex: -1,
      targetGroup: isStart ? "vehicleStart" : "vehicleEnd",
      onResult: (valid, duplicatePlaces) => {
        if (duplicatePlaces.length) {
          wx.showModal({
            title: "发现重复照片",
            content: `所选照片已经存在于${duplicatePlaces.join("、")}中，里程表照片不能与线路照片或另一张里程表照片重复。`,
            showCancel: false
          });
        }
        if (!valid.length) return;
        const photo = valid[0];
        const other = this.data[otherField];
        // 同时排除与另一张里程表照片重复
        if (this.photoFingerprintsMatch(photo, other)) {
          wx.showModal({ title: "照片重复", content: "起始行驶里程数照片与终止行驶里程数照片不能是同一张。", showCancel: false });
          return;
        }
        this.setData({ [field]: {
          path: photo.path,
          sourceFingerprint: photo.sourceFingerprint,
          fingerprint: photo.fingerprint,
          km: this.data[field].km || ""
        } });
      }
    });
  },

  // 采样指纹：文件大小 + 头 32KB + 尾 32KB 的双 hash，仅用于本次会话内照片去重。
  // 旧版 readFileSync 全量读 + 逐字节循环，9 张图在低端机上冻结主线程数十秒，已改为异步采样（约 64KB/张）。
  async photoFingerprint(path) {
    const fs = wx.getFileSystemManager();
    const readChunk = (position, length) => new Promise((resolve, reject) => {
      fs.readFile({
        filePath: path,
        position,
        length,
        success: (res) => resolve(new Uint8Array(res.data)),
        fail: reject
      });
    });
    const fileInfo = await wx.getFileInfo({ filePath: path });
    const size = fileInfo.size;
    const head = await readChunk(0, Math.min(PHOTO_FINGERPRINT_CHUNK, size));
    const tail = size > PHOTO_FINGERPRINT_CHUNK
      ? await readChunk(size - PHOTO_FINGERPRINT_CHUNK, PHOTO_FINGERPRINT_CHUNK)
      : new Uint8Array(0);
    let hash1 = 2166136261;
    let hash2 = 5381;
    const mix = (bytes) => {
      for (let index = 0; index < bytes.length; index++) {
        hash1 ^= bytes[index];
        hash1 = Math.imul(hash1, 16777619);
        hash2 = ((hash2 << 5) + hash2) ^ bytes[index];
      }
    };
    mix(head);
    mix(tail);
    return `${size}-${hash1 >>> 0}-${hash2 >>> 0}`;
  },

  photoFingerprintsMatch(candidate, photo) {
    if (!candidate || !photo) return false;
    return Boolean(
      (candidate.sourceFingerprint && candidate.sourceFingerprint === photo.sourceFingerprint)
      || (candidate.fingerprint && candidate.fingerprint === photo.fingerprint)
    );
  },

  findDuplicatePhoto(fingerprints, excludedLineIndex = -1, excludedGroup = "") {
    for (let lineIndex = 0; lineIndex < this.data.lines.length; lineIndex++) {
      const photos = this.data.lines[lineIndex].photos;
      for (const group of ["start", "end", "km", "work"]) {
        if (lineIndex === excludedLineIndex && group === excludedGroup) continue;
        if (photos[group].some(photo => this.photoFingerprintsMatch(fingerprints, photo))) return { lineIndex, group };
      }
    }
    const start = this.data.vehicleStartPhoto;
    const end = this.data.vehicleEndPhoto;
    if (excludedGroup !== "vehicleStart" && this.photoFingerprintsMatch(fingerprints, start)) return { lineIndex: -1, group: "vehicleStart" };
    if (excludedGroup !== "vehicleEnd" && this.photoFingerprintsMatch(fingerprints, end)) return { lineIndex: -1, group: "vehicleEnd" };
    return null;
  },

  previewPhoto(event) {
    const current = event.currentTarget.dataset.path;
    wx.previewImage({
      current,
      urls: this.data.currentPhotos.map(item => item.path),
      fail: () => wx.showToast({ title: "图片加载失败", icon: "none" })
    });
  },

  previewReferencePhoto() {
    if (this.data.referencePhoto) {
      wx.previewImage({
        current: this.data.referencePhoto,
        urls: [this.data.referencePhoto],
        fail: () => wx.showToast({ title: "图片加载失败", icon: "none" })
      });
    }
  },

  previewVehiclePhoto(event) {
    const isStart = event.currentTarget.dataset.start;
    const field = isStart ? "vehicleStartPhoto" : "vehicleEndPhoto";
    const path = this.data[field].path;
    if (path) {
      wx.previewImage({
        current: path,
        urls: [path],
        fail: () => wx.showToast({ title: "图片加载失败", icon: "none" })
      });
    }
  },

  onVehicleKmInput(event) {
    const field = this.data.stepKey === "vehicleStartKm" ? "vehicleStartPhoto" : "vehicleEndPhoto";
    const value = String(event.detail.value || "").replace(/[^\d]/g, "").replace(/^0+(\d)/, "$1");
    const photo = { ...this.data[field], km: value };
    this.setData({ [field]: photo, vehicleDistanceValue: this.calcVehicleDistance(photo.km, field) });
  },

  calcVehicleDistance(changingValue, changingField) {
    const startKm = changingField === "vehicleStartPhoto" ? changingValue : this.data.vehicleStartPhoto.km;
    const endKm = changingField === "vehicleEndPhoto" ? changingValue : this.data.vehicleEndPhoto.km;
    const start = Number(startKm || 0);
    const end = Number(endKm || 0);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
    return String(end - start);
  },

  vehicleDistance() {
    return this.calcVehicleDistance("", "");
  },

  onPhotoSelection(event) {
    const selected = new Set(event.detail.value.map(Number));
    const lines = this.data.lines;
    const photos = lines[this.data.currentLineIndex].photos[this.data.currentPhotoGroup];
    photos.forEach((photo, index) => { photo.selected = selected.has(index); });
    this.setData({ lines, currentPhotos: photos });
  },

  deleteSelectedPhotos() {
    const lines = this.data.lines;
    const line = lines[this.data.currentLineIndex];
    const before = line.photos[this.data.currentPhotoGroup].length;
    line.photos[this.data.currentPhotoGroup] = line.photos[this.data.currentPhotoGroup].filter(photo => !photo.selected);
    const removed = before - line.photos[this.data.currentPhotoGroup].length;
    if (!removed) return wx.showToast({ title: "请先勾选照片", icon: "none" });
    this.setData({ lines, currentLine: line, currentPhotos: line.photos[this.data.currentPhotoGroup] });
  },

  findStage(key, lineIndex, photoIndex) {
    return this.buildSteps().findIndex(step => step.key === key && step.lineIndex === lineIndex && (photoIndex == null || step.photoIndex === photoIndex));
  },

  onDeleteCurrentPhoto() {
    this.setData({ showDeleteConfirm: true, inputFocused: false });
  },

  cancelDelete() {
    this.setData({ showDeleteConfirm: false, inputFocused: true });
  },

  confirmDelete() {
    const lineIndex = this.data.currentLineIndex;
    const photoIndex = this.data.currentPhotoIndex;
    const lines = this.data.lines;
    const line = lines[lineIndex];
    line.photos.km = line.photos.km.filter((_, i) => i !== photoIndex);
    let targetStage = this.findStage("kmValue", lineIndex, photoIndex);
    if (targetStage < 0) {
      targetStage = line.photos.km.length === 0
        ? this.findStage("kmPhotos", lineIndex)
        : this.findStage("workPhotos", lineIndex);
    }
    this.setData({ lines, currentLine: line, showDeleteConfirm: false, inputFocused: true }, () => this.prepareStage(targetStage));
  },

  findKmDuplicate() {
    const line = this.data.lines[this.data.currentLineIndex];
    const currentIndex = this.data.currentPhotoIndex;
    const currentPhoto = line.photos.km[currentIndex];
    const currentKm = parseKm(currentPhoto && currentPhoto.km);
    if (!Number.isFinite(currentKm)) return null;
    const sameKm = value => Number.isFinite(parseKm(value)) && Math.abs(parseKm(value) - currentKm) < 1e-9;
    if (line.photos.start.length && sameKm(line.startKm)) {
      return {
        current: { photo: currentPhoto, label: `当前照片（第${currentIndex + 1}张）`, group: "km", photoIndex: currentIndex },
        matched: { photo: line.photos.start[0], label: "起始公里标照片", group: "start", photoIndex: 0 }
      };
    }
    if (line.photos.end.length && sameKm(line.endKm)) {
      return {
        current: { photo: currentPhoto, label: `当前照片（第${currentIndex + 1}张）`, group: "km", photoIndex: currentIndex },
        matched: { photo: line.photos.end[0], label: "终止公里标照片", group: "end", photoIndex: 0 }
      };
    }
    for (let i = 0; i < line.photos.km.length; i++) {
      if (i === currentIndex) continue;
      const photo = line.photos.km[i];
      if (sameKm(photo.km)) {
        return {
          current: { photo: currentPhoto, label: `当前照片（第${currentIndex + 1}张）`, group: "km", photoIndex: currentIndex },
          matched: { photo, label: `第${i + 1}张公里标照片`, group: "km", photoIndex: i }
        };
      }
    }
    return null;
  },

  openDuplicateDialog(duplicate) {
    this.setData({
      showDuplicateDialog: true,
      inputFocused: false,
      duplicatePair: [duplicate.current, duplicate.matched],
      duplicateKeepIndex: 0
    });
  },

  onReenterKm() {
    this.setData({ showDuplicateDialog: false, inputFocused: true });
  },

  onReviewDuplicate() {
    this.setData({ showDuplicateDialog: false, showDuplicateReview: true });
  },

  onReviewPhotoTap(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (this.data.duplicateKeepIndex !== index) {
      this.setData({ duplicateKeepIndex: index });
    } else {
      const photo = this.data.duplicatePair[index] && this.data.duplicatePair[index].photo;
      if (photo && photo.path) {
        wx.previewImage({
          current: photo.path,
          urls: this.data.duplicatePair.map(item => item.photo.path),
          fail: () => wx.showToast({ title: "图片加载失败", icon: "none" })
        });
      }
    }
  },

  cancelDuplicateReview() {
    this.setData({ showDuplicateReview: false, showDuplicateDialog: true });
  },

  confirmKeepPhoto() {
    wx.showModal({
      title: "确认保留",
      content: "将删除另一张照片，删除后无法恢复。",
      confirmText: "确定",
      cancelText: "取消",
      success: res => {
        if (res.confirm) this.applyKeepDecision();
      }
    });
  },

  applyKeepDecision() {
    const keepIndex = this.data.duplicateKeepIndex;
    const removeIndex = 1 - keepIndex;
    const keep = this.data.duplicatePair[keepIndex];
    const remove = this.data.duplicatePair[removeIndex];
    const lineIndex = this.data.currentLineIndex;
    const currentPhotoIndex = this.data.currentPhotoIndex;
    const lines = this.data.lines;
    const line = lines[lineIndex];

    if (remove.group === "start") {
      line.photos.start = [keep.photo];
      line.startKm = keep.photo.km || "";
      if (keep.group === "km") {
        line.photos.km = line.photos.km.filter((_, i) => i !== keep.photoIndex);
      }
      this.calculateLine(line);
    } else if (remove.group === "end") {
      line.photos.end = [keep.photo];
      line.endKm = keep.photo.km || "";
      if (keep.group === "km") {
        line.photos.km = line.photos.km.filter((_, i) => i !== keep.photoIndex);
      }
      this.calculateLine(line);
    } else {
      line.photos.km = line.photos.km.filter((_, i) => i !== remove.photoIndex);
    }

    const currentStaysInKm = remove.group === "km" && keep.photoIndex === currentPhotoIndex;
    let nextPhotoIndex;
    if (!currentStaysInKm) {
      // 当前照片已不在 km 数组中（被删除或移到起/终点），下一张填补到 currentPhotoIndex
      nextPhotoIndex = currentPhotoIndex;
    } else if (remove.photoIndex < currentPhotoIndex) {
      // 保留当前照片并删除了同组中排在它前面的重复照片，当前照片前移，下一张正好位于 currentPhotoIndex
      nextPhotoIndex = currentPhotoIndex;
    } else {
      // 保留当前照片，删除的是后面的重复照片，下一张为 currentPhotoIndex + 1
      nextPhotoIndex = currentPhotoIndex + 1;
    }

    let targetStage = this.findStage("kmValue", lineIndex, nextPhotoIndex);
    if (targetStage < 0) {
      targetStage = line.photos.km.length === 0
        ? this.findStage("kmPhotos", lineIndex)
        : this.findStage("workPhotos", lineIndex);
    }

    this.setData({
      lines,
      currentLine: line,
      showDuplicateReview: false,
      showDuplicateDialog: false,
      inputFocused: true,
      duplicatePair: [],
      duplicateKeepIndex: 0
    }, () => this.prepareStage(targetStage));
  },

  onWorkToggle(event) {
    const kind = event.currentTarget.dataset.kind;
    const index = Number(event.currentTarget.dataset.index);
    const list = this.data[kind];
    list[index].checked = event.detail.value;
    this.setData({ [kind]: list });
  },

  onWorkInput(event) {
    const kind = event.currentTarget.dataset.kind;
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    const list = this.data[kind];
    // 过滤非法字符：仅保留数字和小数点，防止粘贴负数、科学计数法等异常值
    const raw = String(event.detail.value || "");
    const filtered = raw.replace(/[^\d.]/g, "").replace(/\.{2,}/g, ".").replace(/^\./, "");
    list[index][field] = filtered;
    this.setData({ [kind]: list });
  },

  selectPatrolStatus(event) {
    const patrolStatus = event.currentTarget.dataset.status;
    this.setData({ patrolStatus });
  },

  onPatrolChange(event) {
    let selected = event.detail.value;
    const set = new Set(selected);
    const patrolOptions = this.data.patrolOptions.map(item => ({ ...item, checked: set.has(item.value) }));
    this.setData({ patrolSelected: selected, patrolOptions });
  },

  onPatrolCount(event) {
    const value = event.currentTarget.dataset.value;
    const patrolOptions = this.data.patrolOptions.map(item => item.value === value ? { ...item, count: event.detail.value } : item);
    this.setData({ patrolOptions });
  },

  onBasicInput(event) {
    const field = event.currentTarget.dataset.field;
    const value = event.detail.value;
    this.setData({ [field]: value });
  },

  selectPeopleCount(event) {
    this.setData({ peopleCount: Number(event.detail.value) + 1 });
  },

  selectVehicleCount(event) {
    const value = event.currentTarget ? Number(event.currentTarget.dataset.count) : Number(event.detail.value);
    if (value === this.data.vehicleCount) return;
    this.setData({
      vehicleCount: value,
      vehicleOver100Km: "",
      vehicleStartPhoto: emptyVehiclePhoto(),
      vehicleEndPhoto: emptyVehiclePhoto(),
      vehicleDistanceValue: ""
    });
  },

  selectVehicleOver100Km(event) {
    const value = event.currentTarget.dataset.value;
    if (value === this.data.vehicleOver100Km) return;
    const updates = { vehicleOver100Km: value };
    if (this.data.vehicleOver100Km === "over" || value === "under") {
      updates.vehicleStartPhoto = emptyVehiclePhoto();
      updates.vehicleEndPhoto = emptyVehiclePhoto();
      updates.vehicleDistanceValue = "";
    }
    this.setData(updates);
  },

  validateCurrent() {
    const key = this.data.stepKey;
    const line = this.data.lines[this.data.currentLineIndex];
    if (key === "date" && !this.data.date) return "请选择工作日期";
    if (key === "startPhoto" && line.photos.start.length !== 1) return "请上传1张起始公里标照片";
    if (key === "endPhoto" && line.photos.end.length !== 1) return "请上传1张终止公里标照片";
    if (key === "kmPhotos" && !line.photos.km.length) return "请上传至少1张公里标照片";
    if (key === "workPhotos" && !line.photos.work.length) return "请上传至少1张工作照片";
    if (key === "vehicleStartPhoto" && !this.data.vehicleStartPhoto.path) return "请上传起始行驶里程数照片";
    if (key === "vehicleStartKm") {
      const value = String(this.data.vehicleStartPhoto.km || "").trim();
      if (!/^\d+$/.test(value)) return "请输入非负整数起始行驶里程数";
    }
    if (key === "vehicleEndPhoto" && !this.data.vehicleEndPhoto.path) return "请上传终止行驶里程数照片";
    if (key === "vehicleEndKm") {
      const value = String(this.data.vehicleEndPhoto.km || "").trim();
      if (!/^\d+$/.test(value)) return "请输入非负整数终止行驶里程数";
      const start = Number(this.data.vehicleStartPhoto.km || 0);
      const end = Number(value);
      if (end < start) return "终止行驶里程数不能小于起始行驶里程数";
      const distance = end - start;
      if (Number(this.data.vehicleCount) === 1 && this.data.vehicleOver100Km === "over" && distance >= 0 && distance <= 100) {
        return VEHICLE_DISTANCE_NOT_OVER_100_MESSAGE;
      }
    }
    if (key === "startKm" && !Number.isFinite(parseKm(line.startKm))) return "请输入正确的起始公里标";
    if (key === "endKm" && (!Number.isFinite(parseKm(line.endKm)) || !line.section)) return "请输入正确的终止公里标";
    if (key === "kmValue") {
      const photo = line.photos.km[this.data.currentPhotoIndex];
      if (!photo || !Number.isFinite(parseKm(photo.km))) return "请输入正确的公里标数字";
    }
    if (key === "patrolStatus" && !this.data.patrolStatus) return "请选择巡视正常或巡视异常";
    if (key === "patrolAbnormal" && !this.data.patrolSelected.length) return "请至少选择一项巡视异常";
    if (key === "patrolAbnormal") {
      const missing = this.data.patrolOptions.some(item => item.checked && !(Number(item.count) > 0));
      if (missing) return "请填写每项异常的发现处数";
    }
    if (key === "vehicleCount" && !(Number(this.data.vehicleCount) >= 0 && Number(this.data.vehicleCount) <= 1)) {
      return "请选择车辆数";
    }
    if (key === "vehicleOver100Km" && !this.data.vehicleOver100Km) {
      return "请选择行驶里程是否超过100km";
    }
    if (key === "people") {
      const leader = String(this.data.leader).trim();
      if (!leader) return "请填写领队姓名";
      if (!/^[\u4e00-\u9fa5]{2,}$/.test(leader)) return "领队姓名需为2个及以上汉字，不含符号、数字或字母";
      if (!(Number(this.data.peopleCount) >= 1 && Number(this.data.peopleCount) <= 6)) return "请选择作业人数";
      const kg = String(this.data.lightKg).trim();
      if (!kg) return "请填写捡拾轻飘物公斤数";
      if (!Number.isFinite(Number(kg)) || Number(kg) <= 0) return "捡拾轻飘物请填写大于0的数字";
    }
    return "";
  },

  nextStep() {
    if (this.data.stepKey === "vehicleEndKm") {
      const start = Number(this.data.vehicleStartPhoto.km || 0);
      const end = Number(this.data.vehicleEndPhoto.km || 0);
      if (end < start) {
        wx.showToast({ title: "终止行驶里程数不能小于起始行驶里程数", icon: "none", duration: 2200 });
        return;
      }
    }
    if (this.data.stepKey === "startKm") {
      const line = this.data.currentLine;
      if (line.outOfRange) {
        const isWorkshop = line.rangeSource === "workshop";
        wx.showModal({
          title: isWorkshop ? "超出车间管辖范围" : "超出线路已知范围",
          content: isWorkshop
            ? "起始公里标不在该车间的管辖范围内，请核对后重新填写。"
            : "起始公里标超出线路已知范围，请核对后重新填写。",
          showCancel: false
        });
        return;
      }
    }
    if (this.data.stepKey === "endKm") {
      const line = this.data.currentLine;
      if (line.outOfRange) {
        const isWorkshop = line.rangeSource === "workshop";
        wx.showModal({
          title: isWorkshop ? "超出车间管辖范围" : "超出线路已知范围",
          content: isWorkshop
            ? "终止公里标不在该车间的管辖范围内，请核对后重新填写。"
            : "终止公里标超出线路已知范围，请核对后重新填写。",
          showCancel: false
        });
        return;
      }
      if (Number(line.distance) >= 30) {
        wx.showModal({
          title: "工作里程超过限制",
          content: "工作里程大于或等于30公里，请重新输入该线路的终止公里标和终止公里标照片。",
          showCancel: false,
          success: () => {
            const lines = this.data.lines;
            const resetLine = lines[this.data.currentLineIndex];
            resetLine.endKm = "";
            resetLine.endStation = "";
            resetLine.section = "";
            resetLine.distance = "";
            resetLine.warning = "";
            resetLine.rangeSource = "";
            resetLine.outOfRange = false;
            resetLine.photos.end = [];
            this.setData({ lines, currentLine: resetLine }, () => this.prepareStage(this.data.stage - 1));
          }
        });
        return;
      }
    }
    const error = this.validateCurrent();
    if (error) {
      const duration = error === VEHICLE_DISTANCE_NOT_OVER_100_MESSAGE ? 3500 : 2200;
      return wx.showToast({ title: error, icon: "none", duration });
    }
    if (this.data.stepKey === "kmValue") {
      const line = this.data.lines[this.data.currentLineIndex];
      const photoIndex = this.data.currentPhotoIndex;
      const photo = line.photos.km[photoIndex];
      const km = parseKm(photo && photo.km);

      if (Number.isFinite(km)) {
        const workshopName = ORG[line.workshopIndex] && ORG[line.workshopIndex].w || "";
        const routeName = routeNames[line.routeIndex];
        const check = kmRangeCheck(routeName, km, workshopName);

        if (check && check.outOfRange) {
          const isWorkshop = check.rangeSource === "workshop";
          wx.showModal({
            title: isWorkshop ? "超出车间管辖范围" : "超出线路已知范围",
            content: isWorkshop
              ? `第${photoIndex + 1}张公里标照片不在该车间的管辖范围内，请重新填写。`
              : `第${photoIndex + 1}张公里标照片超出线路已知范围，请重新填写。`,
            showCancel: false
          });
          return;
        }
      }

      const duplicate = this.findKmDuplicate();
      if (duplicate) {
        this.openDuplicateDialog(duplicate);
        return;
      }
    }
    if (this.data.stepKey === "vehicleCount" && this.data.vehicleCount === 0) {
      return this.prepareStage(this.data.stage + 6);
    }
    if (this.data.stepKey === "vehicleOver100Km" && this.data.vehicleOver100Km === "under") {
      return this.prepareStage(this.data.stage + 5);
    }
    if (this.data.stepKey === "patrolStatus" && this.data.patrolStatus === "normal") {
      return this.prepareStage(this.data.stage + 2);
    }
    this.prepareStage(this.data.stage + 1);
  },

  clearStageAndAfter(fromStage) {
    const oldTotal = this.totalSteps();
    let lines = this.data.lines;
    const updates = { confirmed: false, previewText: "" };

    for (let stage = fromStage; stage < oldTotal; stage++) {
      const { key, lineIndex, photoIndex } = this.keyForStage(stage);
      if (!key) continue;
      const line = lines[lineIndex];

      if (LINE_STEPS.includes(key) && line) {
        if (key === "workshop") {
          Object.assign(line, newLine());
        } else if (key === "district") {
          line.districtIndex = 0;
          const workshop = ORG[line.workshopIndex] || ORG[0];
          line.districtNames = workshop.d.map(item => item[0]);
        } else if (key === "route") {
          line.routeIndex = 0;
        } else if (key === "startPhoto") {
          line.photos.start = [];
        } else if (key === "startKm") {
          line.startKm = "";
          line.startStation = "";
          line.section = "";
          line.distance = "";
          line.warning = "";
        } else if (key === "endPhoto") {
          line.photos.end = [];
        } else if (key === "endKm") {
          line.endKm = "";
          line.endStation = "";
          line.section = "";
          line.distance = "";
          line.warning = "";
        } else if (key === "kmPhotos") {
          line.photos.km = [];
        } else if (key === "workPhotos") {
          line.photos.work = [];
        }
      } else if (key === "kmValue") {
        const photo = line && line.photos.km[photoIndex];
        if (photo) photo.km = "";
      } else if (key === "lineCount") {
        updates.lineCount = 1;
        lines = [newLine()];
      } else if (key === "clear") {
        updates.clearWorks = WORKS_CLEAR.map(item => ({ id: item[0], name: item[1], hasArea: item[2], checked: false, count: "", area: "" }));
        updates.clearNote = "";
      } else if (key === "reinforce") {
        updates.reinforceWorks = WORKS_REINFORCE.map(item => ({ id: item[0], name: item[1], hasArea: item[2], checked: false, count: "", area: "" }));
        updates.reinforceNote = "";
      } else if (key === "patrolStatus") {
        updates.patrolStatus = "";
      } else if (key === "patrolAbnormal") {
        updates.patrolSelected = [];
        updates.patrolOptions = PATROLS.slice(1).map((name, index) => ({ name, value: String(index + 1), checked: false, count: "" }));
      } else if (key === "vehicleCount") {
        updates.vehicleCount = 1;
        updates.vehicleOver100Km = "";
      } else if (key === "vehicleOver100Km") {
        updates.vehicleOver100Km = "";
        updates.vehicleStartPhoto = emptyVehiclePhoto();
        updates.vehicleEndPhoto = emptyVehiclePhoto();
        updates.vehicleDistanceValue = "";
      } else if (key === "vehicleStartPhoto") {
        updates.vehicleStartPhoto = emptyVehiclePhoto();
        updates.vehicleEndPhoto = emptyVehiclePhoto();
        updates.vehicleDistanceValue = "";
      } else if (key === "vehicleStartKm") {
        if (!("vehicleStartPhoto" in updates)) {
          updates.vehicleStartPhoto = { ...this.data.vehicleStartPhoto, km: "" };
        }
        updates.vehicleEndPhoto = emptyVehiclePhoto();
        updates.vehicleDistanceValue = "";
      } else if (key === "vehicleEndPhoto") {
        updates.vehicleEndPhoto = emptyVehiclePhoto();
        updates.vehicleDistanceValue = "";
      } else if (key === "vehicleEndKm") {
        if (!("vehicleEndPhoto" in updates)) {
          updates.vehicleEndPhoto = { ...this.data.vehicleEndPhoto, km: "" };
        }
        updates.vehicleDistanceValue = "";
      } else if (key === "people") {
        Object.assign(updates, {
          lightKg: "",
          peopleCount: 5,
          leader: ""
        });
      }
    }

    updates.lines = lines;
    return updates;
  },

  previousStep() {
    const currentStage = this.data.stage;
    const lastLine = Math.max(0, this.data.lines.length - 1);
    let targetStage = currentStage - 1;
    if (this.data.stepKey === "people" && this.data.patrolStatus === "normal") {
      targetStage = currentStage - 2;
    } else if (this.data.stepKey === "clear" && this.data.vehicleCount === 0) {
      targetStage = this.findStage("vehicleCount", lastLine);
    } else if (this.data.stepKey === "clear" && this.data.vehicleCount === 1 && this.data.vehicleOver100Km === "under") {
      targetStage = this.findStage("vehicleOver100Km", lastLine);
    } else if (this.data.stepKey === "vehicleStartPhoto") {
      targetStage = this.findStage("vehicleOver100Km", lastLine);
    }
    const updates = this.clearStageAndAfter(currentStage);
    this.setData(updates, () => this.prepareStage(targetStage));
  },

  onConfirmChange(event) {
    this.setData({ confirmed: event.detail.value.length > 0 });
  },

  workText(list, prefix) {
    return list.filter(item => item.checked).map(item => {
      const count = Math.max(0, Number(item.count) || 0);
      const area = Math.max(0, Number(item.area) || 0);
      return `${prefix}${item.name}${count}处${item.hasArea && area > 0 ? area + "平米" : ""}`;
    }).join("\n");
  },

  reportText() {
    const lineText = this.data.lines.map((line, index) => {
      const org = ORG[line.workshopIndex] || ORG[0];
      const district = (org && org.d[line.districtIndex]) || (org && org.d[0]);
      const routeName = routeNames[line.routeIndex] || routeNames[0];
      const kmValues = line.photos.km.map(photo => normalizeKmText(photo.km || "").trim()).filter(Boolean).join("、");
      return [
        `第${index + 1}条线路：${routeName}`,
        `车间：${org.w}`,
        `工区：${district[0]}`,
        `作业区间：${line.section}`,
        `公里标：${normalizeKmText(line.startKm)} 至 ${normalizeKmText(line.endKm)}`,
        `公里数：${line.distance}`,
        `照片：起止公里标照片${line.photos.start.length + line.photos.end.length}张、所有公里标照片${line.photos.km.length}张${kmValues ? `（${kmValues}）` : ""}、工作照片${line.photos.work.length}张`
      ].join("\n");
    }).join("\n\n");
    const total = this.data.lines.reduce((sum, line) => sum + Number(line.distance || 0), 0);
    // 清除/压实加固未勾选、巡视正常时，对应内容不写入汇报；全部为空时连标题一起省略
    const summaryLines = [];
    if (this.data.clearWorks.some(item => item.checked)) summaryLines.push(this.workText(this.data.clearWorks, "清除"));
    const clearNote = String(this.data.clearNote || "").trim();
    if (clearNote) summaryLines.push(`未开展清除工作的原因：${clearNote}`);
    if (this.data.reinforceWorks.some(item => item.checked)) summaryLines.push(this.workText(this.data.reinforceWorks, "压实加固"));
    const reinforceNote = String(this.data.reinforceNote || "").trim();
    if (reinforceNote) summaryLines.push(`未开展压实加固工作的原因：${reinforceNote}`);
    if (this.data.patrolStatus === "abnormal") {
      const abnormal = this.data.patrolOptions.filter(item => item.checked).map(item => `${item.name}${item.count || 0}处`).join("；");
      summaryLines.push(`巡视：${abnormal}`);
    }
    // 轻飘物公斤数去掉前导零，小数最多保留三位（四舍五入）
    const lightKg = Number((Number(this.data.lightKg) || 0).toFixed(3));
    return [
      `日期：${this.data.date}`, `线路数量：${this.data.lines.length}`, "", lineText, "",
      ...(summaryLines.length ? ["当日汇总工作内容：", ...summaryLines] : []),
      ...(Number(this.data.vehicleCount) === 1 && this.data.vehicleOver100Km === "over" ? [
        `作业车辆起始行驶里程数：${this.data.vehicleStartPhoto.km || 0}公里`,
        `作业车辆终止行驶里程数：${this.data.vehicleEndPhoto.km || 0}公里`,
        `作业车辆合计行驶里程数：${this.vehicleDistance()}公里`,
        `作业车辆行驶里程数照片：${(this.data.vehicleStartPhoto.path ? 1 : 0) + (this.data.vehicleEndPhoto.path ? 1 : 0)}张`
      ] : Number(this.data.vehicleCount) === 1 && this.data.vehicleOver100Km === "under" ? [
        `作业车辆合计行驶里程数：99公里`
      ] : []),
      `捡拾轻飘物：${lightKg}公斤`,
      `合计公里数：${total.toFixed(3)}`,
      `作业人数：${this.data.vehicleCount || 0}车${this.data.peopleCount || 0}人`,
      `领队姓名：${String(this.data.leader).trim()}`
    ].join("\n");
  },

  packageName() {
    const line = this.data.lines[0];
    const org = ORG[line.workshopIndex] || ORG[0];
    const district = (org && org.d[line.districtIndex]) || (org && org.d[0]);
    return `${safe(this.data.date)}-${safe(org.w)}-${safe(district[0])}-${safe(this.data.leader)}.zip`;
  },

  async buildPackage() {
    const fs = wx.getFileSystemManager();
    const fileName = this.packageName();
    const filePath = `${wx.env.USER_DATA_PATH}/${fileName}`;
    this.cleanOldPackages(fs);
    const plan = await this.buildEntryPlan(fs);
    // 单张照片超过分包上限：无论整包还是分包都无法写入，提前终止并给出可操作提示
    const oversized = plan.photos.find(photo => photo.data.length > ZIP_PART_LIMIT);
    if (oversized) {
      const sizeMB = (oversized.data.length / 1024 / 1024).toFixed(1);
      const error = new Error(`照片「${oversized.name.split("/").pop()}」体积达 ${sizeMB}MB，超过单包限制，请删除该照片后重新拍摄或选择。`);
      error.oversizedPhoto = true;
      throw error;
    }
    // 预估总体积超过分包阈值时直接走分包：避免先构建整包造成约 2 倍内存峰值（低端机会在 makeZip 阶段 OOM 闪退，走不到原拆包兜底）
    if (plan.totalSize > ZIP_SPLIT_THRESHOLD) {
      return { parts: await this.writeParts(plan, fileName, fs) };
    }
    // 照片保持原始分辨率，优先打单个工作包；写入超出微信本地存储限额时自动拆成多个分包
    const full = await makeZip([plan.textEntry, ...plan.folders, ...plan.photos], (done, total) => {
      this.updateProcessingLoading(`打包中 ${done}/${total}`);
    });
    try {
      fs.writeFileSync(filePath, full);
      return { single: { filePath, fileName } };
    } catch (error) {
      try { fs.unlinkSync(filePath); } catch (ignored) {}
      if (!this.isStorageLimit(error)) throw error;
    }
    // 兜底路径：预估未超限但实际写入仍失败（如存储配额被其他文件占用），拆分成多个分包并立即写入文件
    return { parts: await this.writeParts(plan, fileName, fs) };
  },

  // 分包生成并逐个写入文件，每个分包的 zip buffer 独立分配（峰值约一个分包大小）
  async writeParts(plan, fileName, fs) {
    const parts = this.splitPlan(plan, fileName);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const data = await makeZip(part.entries, (done, total) => {
        this.updateProcessingLoading(`打包第 ${i + 1}/${parts.length} 包（${done}/${total}）`);
      });
      fs.writeFileSync(part.filePath, data);
    }
    return parts;
  },

  async buildEntryPlan(fs) {
    const textEntry = { name: this.packageName().replace(/\.zip$/i, ".txt"), data: `\ufeff${this.reportText()}` };
    const folders = [];
    const photos = [];
    let totalSize = 0;
    // 逐张读照片：更新进度并让出主线程，避免大包阻塞界面造成"一直转圈"
    const totalPhotos = this.data.lines.reduce((sum, line) => sum + line.photos.start.length + line.photos.end.length + line.photos.km.length + line.photos.work.length, 0)
      + (Number(this.data.vehicleCount) === 1 && this.data.vehicleOver100Km === "over" ? (this.data.vehicleStartPhoto.path ? 1 : 0) + (this.data.vehicleEndPhoto.path ? 1 : 0) : 0);
    let readPhotos = 0;
    const trackRead = async () => {
      readPhotos += 1;
      this.updateProcessingLoading(`读取照片 ${readPhotos}/${totalPhotos}`);
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    for (let lineIndex = 0; lineIndex < this.data.lines.length; lineIndex++) {
      const line = this.data.lines[lineIndex];
      const org = ORG[line.workshopIndex] || ORG[0];
      const district = (org && org.d[line.districtIndex]) || (org && org.d[0]);
      const route = routeNames[line.routeIndex] || routeNames[0];
      const folder = `线路${String(lineIndex + 1).padStart(2, "0")}-${safe(org.w)}-${safe(district[0])}-${safe(route)}-${safe(line.section)}`;
      folders.push(
        { name: `${folder}/起止公里标照片/`, data: new Uint8Array(0) },
        { name: `${folder}/所有公里标照片/`, data: new Uint8Array(0) },
        { name: `${folder}/工作照片/`, data: new Uint8Array(0) }
      );
      const groups = [
        ["start", "起止公里标照片", `起始点-${safe(normalizeKmText(line.startKm))}`],
        ["end", "起止公里标照片", `终止点-${safe(normalizeKmText(line.endKm))}`],
        ["km", "所有公里标照片", `${safe(route)}-公里标照片`],
        ["work", "工作照片", `${safe(route)}-工作照片`]
      ];
      for (const [key, directory, prefix] of groups) {
        const usedNames = new Set();
        for (let index = 0; index < line.photos[key].length; index++) {
          const photo = line.photos[key][index];
          const buffer = fs.readFileSync(photo.path);
          totalSize += buffer.byteLength;
          await trackRead();
          // 起点、终点照片各限1张，直接命名不带序号；批量照片保留两位序号
          let base = key === "start" || key === "end" ? prefix : `${prefix}-${String(index + 1).padStart(2, "0")}`;
          if (key === "km") {
            // 其余公里标照片按"线路名-公里标数字"命名，重名时追加序号
            const kmText = normalizeKmText(String(photo.km || "")).trim().toUpperCase().replace(/\s+/g, "");
            if (kmText) {
              base = `${safe(route)}-${safe(kmText)}`;
              if (usedNames.has(base)) {
                let counter = 2;
                while (usedNames.has(`${safe(route)}-${safe(kmText)}-${counter}`)) counter += 1;
                base = `${safe(route)}-${safe(kmText)}-${counter}`;
              }
              usedNames.add(base);
            }
          }
          // 照片按原始分辨率原样打包，不做压缩或缩放
          photos.push({ name: `${folder}/${directory}/${base}.jpg`, data: new Uint8Array(buffer) });
        }
      }
    }
    // 行驶里程数照片单独放一个文件夹，按里程数字命名；仅 1 辆车且超过 100km 时生成
    if (Number(this.data.vehicleCount) === 1 && this.data.vehicleOver100Km === "over") {
      const vehicleFolder = "行驶里程数照片/";
      folders.push({ name: vehicleFolder, data: new Uint8Array(0) });
      const startKm = normalizeKmText(String(this.data.vehicleStartPhoto.km || "")).trim();
      const endKm = normalizeKmText(String(this.data.vehicleEndPhoto.km || "")).trim();
      if (this.data.vehicleStartPhoto.path) {
        const startBuffer = fs.readFileSync(this.data.vehicleStartPhoto.path);
        totalSize += startBuffer.byteLength;
        photos.push({
          name: `${vehicleFolder}起始行驶里程-${safe(startKm)}.jpg`,
          data: new Uint8Array(startBuffer)
        });
      }
      if (this.data.vehicleEndPhoto.path) {
        const endBuffer = fs.readFileSync(this.data.vehicleEndPhoto.path);
        totalSize += endBuffer.byteLength;
        photos.push({
          name: `${vehicleFolder}终止行驶里程-${safe(endKm)}.jpg`,
          data: new Uint8Array(endBuffer)
        });
      }
    }
    return { textEntry, folders, photos, totalSize };
  },

  // 删除以往生成的工作包，防止 zip 在微信本地文件目录里越积越多、占满存储配额
  cleanOldPackages(fs) {
    try {
      const dir = wx.env.USER_DATA_PATH;
      fs.readdirSync(dir).forEach(name => {
        if (!/\.zip$/i.test(name)) return;
        try { fs.unlinkSync(`${dir}/${name}`); } catch (error) {}
      });
    } catch (error) {}
  },

  isStorageLimit(error) {
    return /maximum size|storage limit/i.test(String((error && (error.errMsg || error.message)) || error));
  },

  // 单包写不下时按体积分包：每个分包都含完整目录结构，汇报 txt 放在第 1 包
  splitPlan(plan, fileName) {
    const baseName = fileName.replace(/\.zip$/i, "");
    const chunks = [];
    let current = [];
    let currentSize = 0;
    plan.photos.forEach(photo => {
      if (current.length && currentSize + photo.data.length > ZIP_SPLIT_THRESHOLD) {
        chunks.push(current);
        current = [];
        currentSize = 0;
      }
      current.push(photo);
      currentSize += photo.data.length;
    });
    if (current.length) chunks.push(current);
    return chunks.map((photos, index) => {
      const partName = `${baseName}-第${index + 1}包-共${chunks.length}包.zip`;
      return {
        fileName: partName,
        filePath: `${wx.env.USER_DATA_PATH}/${partName}`,
        entries: [...(index === 0 ? [plan.textEntry] : []), ...plan.folders, ...photos]
      };
    });
  },

  // 工作包生成完成后：
  // - 手机端必须在弹窗确认回调里同步调用 shareFileMessage（微信 TAP 手势限制）；
  // - PC 端直接调用 saveFileToDisk 即可（该 API 仅 PC 端支持），失败时弹出错误详情。
  promptSend(plan) {
    if (plan.single) {
      wx.showModal({
        title: "工作包已生成",
        content: "请点击下方按钮发送至微信。",
        showCancel: false,
        confirmText: "立即发送",
        success: (res) => {
          if (!res.confirm) return;
          wx.shareFileMessage({
            filePath: plan.single.filePath,
            fileName: plan.single.fileName,
            fail: (err) => {
              if (!String((err && err.errMsg) || "").includes("cancel")) this.showSendError(err);
            }
          });
        }
      });
    } else {
      wx.showModal({
        title: "内容较多，分包发送",
        content: `本次内容较多，已分成 ${plan.parts.length} 个压缩包，请按提示逐条发送到同一个聊天窗口。`,
        showCancel: false,
        confirmText: "开始发送",
        success: () => this.promptSendParts(plan.parts, 0)
      });
    }
  },

  promptSendParts(parts, index) {
    const total = parts.length;
    wx.showModal({
      title: `发送工作包（${index + 1}/${total}）`,
      content: `第 ${index + 1}/${total} 包已生成，请点击发送。`,
      showCancel: index < total - 1,
      cancelText: "结束发送",
      confirmText: "立即发送",
      success: (res) => {
        if (!res.confirm) return;
        wx.shareFileMessage({
          filePath: parts[index].filePath,
          fileName: parts[index].fileName,
          // 仅在真正发送成功后推进下一包；用户取消或失败时停止，避免取消后还连环弹窗
          success: () => {
            if (index < total - 1) setTimeout(() => { if (!this._isUnloaded) this.promptSendParts(parts, index + 1); }, 300);
            else wx.showToast({ title: "全部分包已发送", icon: "success" });
          },
          fail: (err) => {
            if (String((err && err.errMsg) || "").includes("cancel")) {
              if (index < total - 1) wx.showToast({ title: `已取消，还有 ${total - index - 1} 包未发送`, icon: "none" });
              return;
            }
            this.showSendError(err, `第 ${index + 1}/${total} 包发送失败`);
          }
        });
      }
    });
  },

  saveToDiskDirect(plan) {
    if (plan.single) {
      wx.saveFileToDisk({
        filePath: plan.single.filePath,
        success: () => wx.showToast({ title: "已保存到电脑", icon: "success" }),
        fail: (err) => this.showSendError(err, "保存失败")
      });
    } else {
      this.savePartsToDisk(plan.parts, 0);
    }
  },

  savePartsToDisk(parts, index) {
    const total = parts.length;
    wx.saveFileToDisk({
      filePath: parts[index].filePath,
      success: () => {
        if (index < total - 1) setTimeout(() => { if (!this._isUnloaded) this.savePartsToDisk(parts, index + 1); }, 300);
        else wx.showToast({ title: "全部分包已保存", icon: "success" });
      },
      fail: (err) => this.showSendError(err, `第 ${index + 1}/${total} 包保存失败`)
    });
  },

  showSendError(error, title = "发送失败") {
    const message = String((error && (error.errMsg || error.message)) || error);
    wx.showModal({ title, content: message, showCancel: false });
  },

  async sharePackage() {
    if (!this.data.confirmed) return wx.showToast({ title: "请先确认内容无误", icon: "none" });
    if (this.data.building) return;
    this.setData({ building: true });
    this.showProcessingLoading("生成工作包");
    try {
      const plan = await this.buildPackage();
      this.hideProcessingLoading();
      this.setData({ building: false });
      const isPC = this.data.isPC && wx.saveFileToDisk;
      if (isPC) this.saveToDiskDirect(plan);
      else this.promptSend(plan);
    } catch (error) {
      this.hideProcessingLoading();
      const message = String((error && (error.errMsg || error.message)) || error);
      if (message.includes("cancel")) return;
      if (error.oversizedPhoto) {
        wx.showModal({ title: "照片体积超限", content: message, showCancel: false });
        return;
      }
      if (this.isStorageLimit(error)) {
        wx.showModal({
          title: "发送失败",
          content: "微信本地存储空间不足，请前往 我-设置-通用-存储空间 清理微信缓存后重试。",
          showCancel: false
        });
        return;
      }
      wx.showModal({ title: "发送失败", content: message, showCancel: false });
    } finally {
      this.setData({ building: false });
    }
  }
});
