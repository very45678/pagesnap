(() => {
  const uploadZone = document.getElementById('uploadZone');
  const fileInput = document.getElementById('fileInput');
  const selectBtn = document.getElementById('selectBtn');
  const progressSection = document.getElementById('progressSection');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');
  const errorSection = document.getElementById('errorSection');
  const errorText = document.getElementById('errorText');
  const retryBtn = document.getElementById('retryBtn');
  const resultSection = document.getElementById('resultSection');
  const resultInfo = document.getElementById('resultInfo');
  const imageContainer = document.getElementById('imageContainer');
  const downloadBtn = document.getElementById('downloadBtn');
  const convertAgainBtn = document.getElementById('convertAgainBtn');

  let currentJobId = '';

  // 阻止浏览器默认拖拽行为
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(event => {
    document.addEventListener(event, e => e.preventDefault());
  });

  uploadZone.addEventListener('dragover', () => uploadZone.classList.add('dragover'));
  uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('dragover'));
  uploadZone.addEventListener('drop', e => {
    uploadZone.classList.remove('dragover');
    const files = e.dataTransfer.files;
    if (files.length > 0) handleFile(files[0]);
  });

  selectBtn.addEventListener('click', () => fileInput.click());
  uploadZone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => {
    if (e.target.files.length > 0) handleFile(e.target.files[0]);
  });

  retryBtn.addEventListener('click', resetUI);
  convertAgainBtn.addEventListener('click', resetUI);

  downloadBtn.addEventListener('click', () => {
    if (!currentJobId) return;
    const link = document.createElement('a');
    link.href = `/api/download/${currentJobId}`;
    link.download = '';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });

  function resetUI() {
    errorSection.hidden = true;
    resultSection.hidden = true;
    progressSection.hidden = true;
    uploadZone.hidden = false;
    fileInput.value = '';
    currentJobId = '';
    imageContainer.innerHTML = '';
  }

  function showError(msg) {
    errorText.textContent = msg;
    errorSection.hidden = false;
    progressSection.hidden = true;
  }

  function handleFile(file) {
    if (file.type !== 'application/pdf') {
      showError('请选择 PDF 文件');
      return;
    }

    if (file.size > 50 * 1024 * 1024) {
      showError('文件大小不能超过 50MB');
      return;
    }

    uploadZone.hidden = true;
    errorSection.hidden = true;
    resultSection.hidden = true;
    progressSection.hidden = false;
    progressBar.style.width = '0%';
    progressText.textContent = '正在上传 PDF...';

    const formData = new FormData();
    formData.append('pdf', file);

    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        const uploadPercent = Math.round((e.loaded / e.total) * 70);
        progressBar.style.width = uploadPercent + '%';
        progressText.textContent = `正在上传... ${Math.round((e.loaded / e.total) * 100)}%`;
      }
    });

    xhr.upload.addEventListener('load', () => {
      progressBar.style.width = '70%';
      progressText.textContent = '正在转换 PDF...';
    });

    xhr.addEventListener('load', () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 400) {
          throw new Error(data.error || '转换失败');
        }
        progressBar.style.width = '100%';
        progressText.textContent = '转换完成！';
        setTimeout(() => {
          progressSection.hidden = true;
          showResult(data);
        }, 300);
      } catch (err) {
        showError(err.message);
      }
    });

    xhr.addEventListener('error', () => {
      showError('网络错误，请重试');
    });

    xhr.open('POST', '/api/convert');
    xhr.send(formData);
  }

  function showResult(data) {
    resultSection.hidden = false;
    currentJobId = data.jobId;
    downloadBtn.textContent = data.images.length > 1 ? '下载压缩包' : '下载图片';

    const segInfo = data.segmentCount > 1
      ? `（因图片过大已分为 ${data.segmentCount} 段）`
      : '';
    const warnInfo = data.warning ? `\n⚠ ${data.warning}` : '';
    resultInfo.textContent = `共 ${data.totalPages} 页${segInfo}${warnInfo}`;

    imageContainer.innerHTML = '';
    imageContainer.hidden = false;
    for (const src of data.images) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = '合并后的长图';
      imageContainer.appendChild(img);
    }
  }
})();
