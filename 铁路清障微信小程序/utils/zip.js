const encoder = {
  encode(value) {
    const text = String(value);
    const bytes = [];
    for (let index = 0; index < text.length; index++) {
      let code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
        const low = text.charCodeAt(++index);
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
      }
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(bytes);
  }
};

// CRC32 查表：启动时生成 256 项表，之后每字节 1 次查表替代 8 次逐位循环
// 与逐位算法结果完全一致（同一多项式 0xEDB88320），速度提升约 6-10 倍
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 生成 zip（store 不压缩格式）。异步实现：每处理完一个条目让出一次主线程，
// 并通过 onProgress(done, total) 回报进度，避免大包阻塞 UI 造成"一直转圈"。
// 输出字节布局与旧版完全一致：本地头 30B + 中央目录 46B/条 + 结尾记录 22B。
async function makeZip(entries, onProgress) {
  // 第一遍：编码文件名、计算 CRC、累计各部分尺寸
  const prepared = new Array(entries.length);
  let bodySize = 0;
  let centralSize = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const name = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data));
    prepared[i] = {
      name,
      data,
      crc: crc32(data),
      isDir: String(entry.name).endsWith("/"),
      offset: bodySize
    };
    bodySize += 30 + name.length + data.length;
    centralSize += 46 + name.length;
    if (onProgress) onProgress(i + 1, entries.length);
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  // 一次性分配完整 buffer 顺序写入，避免多级 concat 的全量拷贝（峰值内存从约 3 倍降到 1 倍）
  const out = new Uint8Array(bodySize + centralSize + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  // 本地文件头 + 数据
  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true); pos += 4;
    view.setUint16(pos, 20, true); pos += 2;      // 解压所需版本
    view.setUint16(pos, 0x0800, true); pos += 2;  // UTF-8 文件名标志
    view.setUint16(pos, 0, true); pos += 2;       // 存储方式：不压缩
    view.setUint16(pos, 0, true); pos += 2;       // 修改时间
    view.setUint16(pos, 0, true); pos += 2;       // 修改日期
    view.setUint32(pos, item.crc, true); pos += 4;
    view.setUint32(pos, item.data.length, true); pos += 4;
    view.setUint32(pos, item.data.length, true); pos += 4;
    view.setUint16(pos, item.name.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;       // 扩展字段长度
    out.set(item.name, pos); pos += item.name.length;
    out.set(item.data, pos); pos += item.data.length;
  }

  // 中央目录
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true); pos += 4;
    view.setUint16(pos, 20, true); pos += 2;      // 制作版本
    view.setUint16(pos, 20, true); pos += 2;      // 解压所需版本
    view.setUint16(pos, 0x0800, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint32(pos, item.crc, true); pos += 4;
    view.setUint32(pos, item.data.length, true); pos += 4;
    view.setUint32(pos, item.data.length, true); pos += 4;
    view.setUint16(pos, item.name.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;       // 扩展字段
    view.setUint16(pos, 0, true); pos += 2;       // 注释
    view.setUint16(pos, 0, true); pos += 2;       // 起始磁盘号
    view.setUint16(pos, 0, true); pos += 2;       // 内部属性
    view.setUint32(pos, item.isDir ? 0x10 : 0, true); pos += 4; // 外部属性：目录标志
    view.setUint32(pos, item.offset, true); pos += 4;
    out.set(item.name, pos); pos += item.name.length;
  }

  // 结尾记录
  view.setUint32(pos, 0x06054b50, true); pos += 4;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint32(pos, centralSize, true); pos += 4;
  view.setUint32(pos, bodySize, true); pos += 4;
  view.setUint16(pos, 0, true); pos += 2;

  return out.buffer;
}

module.exports = { makeZip, encoder };
