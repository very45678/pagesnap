const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');
const { ZipArchive } = require('archiver');

const router = express.Router();

const uploadsDir = path.join(__dirname, '..', 'uploads');
const outputDir = path.join(__dirname, '..', 'output');

const TARGET_WIDTH = 750;
const PDF_SCALE = 3;
const MAX_SEGMENT_HEIGHT = 100000;
const MAX_SIZE = 2 * 1024 * 1024;
const MAX_SEGMENT_COUNT = 100;
const MAX_FILE_SIZE = 50 * 1024 * 1024;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 确保目录存在
[uploadsDir, outputDir].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, `${uuidv4()}.pdf`)
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('只允许上传 PDF 文件'));
    }
    cb(null, true);
  }
});

/**
 * 输出为 PNG 无损格式，保证 OCR 零误读
 * 超限时返回 fit=false，由调用方增加分段数来缩小每段体积
 */
async function exportSegment(sharpInstance, targetSize) {
  const pngBuffer = await sharpInstance.clone()
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: pngBuffer,
    fit: pngBuffer.length <= targetSize,
    format: 'png'
  };
}

/**
 * 将页面按高度均匀分成 segmentCount 段
 */
function splitPagesByCount(resizedPages, pageHeights, segmentCount) {
  const totalHeight = pageHeights.reduce((sum, h) => sum + h, 0);
  const targetHeightPerSegment = totalHeight / segmentCount;

  const segments = [];
  let currentPages = [];
  let currentHeight = 0;

  for (let i = 0; i < resizedPages.length; i++) {
    currentPages.push({ buffer: resizedPages[i], height: pageHeights[i] });
    currentHeight += pageHeights[i];

    if (currentHeight >= targetHeightPerSegment && segments.length < segmentCount - 1) {
      segments.push({ pages: currentPages, height: currentHeight });
      currentPages = [];
      currentHeight = 0;
    }
  }

  if (currentPages.length > 0) {
    segments.push({ pages: currentPages, height: currentHeight });
  }

  return segments;
}

/**
 * 将一段页面合并为 sharp 实例
 */
function mergeSegmentToSharp(seg) {
  let top = 0;
  const compositeOps = [];
  for (const page of seg.pages) {
    compositeOps.push({ input: page.buffer, top, left: 0 });
    top += page.height;
  }

  return sharp({
    create: {
      width: TARGET_WIDTH,
      height: seg.height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 }
    }
  }).composite(compositeOps);
}

router.post('/convert', (req, res) => {
  upload.single('pdf')(req, res, async (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: '文件大小不能超过 50MB' });
        }
        return res.status(400).json({ error: '上传失败，请重试' });
      }
      return res.status(400).json({ error: '上传失败，请重试' });
    }

    if (!req.file) {
      return res.status(400).json({ error: '请选择要上传的 PDF 文件' });
    }

    const jobId = uuidv4();
    const jobOutputDir = path.join(outputDir, jobId);

    try {
      await fsp.mkdir(jobOutputDir, { recursive: true });

      const { pdf } = await import('pdf-to-img');
      const pdfjsPath = path.dirname(require.resolve('pdfjs-dist/package.json')).split(path.sep).join('/');

      let doc;
      try {
        doc = await pdf(req.file.path, {
          scale: PDF_SCALE,
          docInitParams: {
            standardFontDataUrl: pdfjsPath + '/standard_fonts/',
            cMapUrl: pdfjsPath + '/cmaps/',
            cMapPacked: true,
          }
        });

        // 1. 逐页渲染并缩放
        //    锐化 → 高对比度增强 → 直方图拉伸
        //    高对比度将灰色抗锯齿像素推向纯黑/纯白，消除 OCR 误读根源
        const resizeResults = [];
        for await (const pageBuffer of doc) {
          const { data, info } = await sharp(pageBuffer)
            .resize({ width: TARGET_WIDTH, withoutEnlargement: true })
            .sharpen({ sigma: 0.8 })
            .linear(1.5, -64)
            .normalize()
            .toBuffer({ resolveWithObject: true });
          resizeResults.push({ buffer: data, height: info.height });
        }

        if (resizeResults.length === 0) {
          throw new Error('PDF 文件中没有页面');
        }

        const resizedPages = resizeResults.map(r => r.buffer);
        const pageHeights = resizeResults.map(r => r.height);

        // 2. 逐步增加分段数，缓存试探阶段的结果以避免重复处理
        let segmentCount = 1;
        let segments;
        let cachedResults = null;
        let reachedMaxSegments = false;

        while (segmentCount <= MAX_SEGMENT_COUNT) {
          segments = splitPagesByCount(resizedPages, pageHeights, segmentCount);
          cachedResults = [];
          let allFit = true;

          for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            if (seg.height > MAX_SEGMENT_HEIGHT) {
              allFit = false;
              break;
            }
            const mergedSharp = mergeSegmentToSharp(seg);
            const result = await exportSegment(mergedSharp, MAX_SIZE);
            cachedResults[i] = result;
            if (!result.fit) {
              allFit = false;
              break;
            }
          }

          if (allFit) break;

          segmentCount++;
          if (segmentCount > MAX_SEGMENT_COUNT) {
            reachedMaxSegments = true;
          }
        }

        // 3. 生成最终图片，优先使用缓存结果
        const images = [];
        for (let s = 0; s < segments.length; s++) {
          let finalBuffer;
          let resultFormat;
          if (cachedResults[s] && cachedResults[s].fit) {
            finalBuffer = cachedResults[s].buffer;
            resultFormat = cachedResults[s].format;
          } else {
            const mergedSharp = mergeSegmentToSharp(segments[s]);
            const result = await exportSegment(mergedSharp, MAX_SIZE);
            finalBuffer = result.buffer;
            resultFormat = result.format;
          }
          const outputFilename = segments.length === 1
            ? `merged.${resultFormat}`
            : `merged-${String(s + 1).padStart(3, '0')}.${resultFormat}`;
          await fsp.writeFile(path.join(jobOutputDir, outputFilename), finalBuffer);
          images.push(`/output/${jobId}/${outputFilename}`);
        }

        // 4. 清理临时文件
        await fsp.unlink(req.file.path);

        const response = {
          jobId,
          totalPages: resizeResults.length,
          images,
          segmentCount: segments.length
        };

        if (reachedMaxSegments) {
          response.warning = '已达到最大分段数，部分图片文件较大';
        }

        res.json(response);
      } finally {
        try { doc?.destroy(); } catch (_) { /* ignore */ }
      }
    } catch (convertErr) {
      await fsp.rm(jobOutputDir, { recursive: true, force: true }).catch(() => {});
      if (req.file) {
        await fsp.unlink(req.file.path).catch(() => {});
      }
      console.error('PDF conversion error:', convertErr);
      res.status(500).json({ error: 'PDF 转换失败，请检查文件是否有效' });
    }
  });
});

/**
 * ZIP 下载接口：将某个 jobId 下的所有图片打包为 ZIP
 */
router.get('/download/:jobId', async (req, res) => {
  const { jobId } = req.params;

  if (!UUID_REGEX.test(jobId)) {
    return res.status(400).json({ error: '无效的请求' });
  }

  const jobDir = path.join(outputDir, jobId);

  try {
    await fsp.access(jobDir);
    const files = await fsp.readdir(jobDir);

    if (files.length === 0) {
      return res.status(404).json({ error: '没有可下载的文件' });
    }

    // 单张图片直接返回，无需打包
    if (files.length === 1) {
      const filePath = path.join(jobDir, files[0]);
      const ext = path.extname(files[0]).slice(1);
      res.setHeader('Content-Type', ext === 'png' ? 'image/png' : 'image/jpeg');
      res.setHeader('Content-Disposition', `attachment; filename="${files[0]}"`);
      return fs.createReadStream(filePath).pipe(res);
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="pagesnap-${jobId}.zip"`);

    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on('error', (err) => {
      console.error('Archive error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: '打包失败' });
      } else {
        res.end();
      }
    });
    archive.pipe(res);

    for (const file of files) {
      archive.file(path.join(jobDir, file), { name: file });
    }

    await archive.finalize();
  } catch (_) {
    if (!res.headersSent) {
      res.status(404).json({ error: '文件不存在或已过期' });
    }
  }
});

module.exports = router;
