const express = require('express');
const path = require('path');
const convertRouter = require('./routes/convert');

const app = express();
const PORT = process.env.PORT || 3000;

// 静态文件服务 - 前端页面
app.use(express.static(path.join(__dirname, '..', 'public')));

// 转换后的图片可访问
app.use('/output', express.static(path.join(__dirname, 'output')));

// 转换路由
app.use('/api', convertRouter);

app.listen(PORT, () => {
  console.log(`PageSnap server running at http://localhost:${PORT}`);
});
