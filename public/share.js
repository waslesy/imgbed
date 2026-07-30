import { copyShareLink } from './share-utils.js';

const token = location.pathname.split('/').filter(Boolean).at(-1);
const access = document.querySelector('#shareAccess');
const content = document.querySelector('#shareContent');
const form = document.querySelector('#sharePasswordForm');
const message = document.querySelector('#shareMessage');
const toast = document.querySelector('#toast');
const copyButton = document.querySelector('#copyShareLink');

function notify(text) {
  toast.textContent = text;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2200);
}

function imageCard(image) {
  const article = document.createElement('article');
  article.className = 'share-image';
  const picture = document.createElement('img');
  picture.src = image.thumbnailUrl;
  picture.alt = image.name;
  picture.loading = 'lazy';
  picture.addEventListener(
    'error',
    () => {
      picture.src = image.originalUrl;
    },
    { once: true },
  );
  const footer = document.createElement('div');
  const download = document.createElement('a');
  download.className = 'action-link filled-button compact';
  download.href = `${image.originalUrl}?download=1`;
  download.textContent = '下载原图';
  footer.append(download);
  const name = document.createElement('strong');
  name.textContent = image.name;
  article.append(picture, name, footer);
  return article;
}

function render(share) {
  access.classList.add('hidden');
  content.classList.remove('hidden');
  const images = share.image ? [share.image] : share.album.images;
  document.querySelector('#shareTitle').textContent = share.image
    ? share.image.name
    : share.album.name;
  document.querySelector('#shareDescription').textContent = share.album?.description || '';
  document.querySelector('#shareExpiry').textContent = share.expiresAt
    ? `有效期至 ${new Date(share.expiresAt).toLocaleString('zh-CN')}`
    : '长期有效';
  document.querySelector('#shareGallery').replaceChildren(...images.map(imageCard));
}

copyButton.addEventListener('click', () => {
  copyShareLink(location)
    .then((copied) => notify(copied ? '已复制分享链接' : '复制失败，请手动复制地址栏链接'))
    .catch(() => notify('复制失败，请手动复制地址栏链接'));
});

async function openShare(password) {
  const response = await fetch(`/api/public/shares/${encodeURIComponent(token)}/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(password ? { password } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || '分享无法访问');
  if (data.share.requiresPassword) {
    access.querySelector('h1').textContent = '这个分享受密码保护';
    message.textContent = password ? '密码不正确，请重新输入' : '输入分享密码后继续';
    form.classList.remove('hidden');
    document.querySelector('#sharePassword').focus();
    return;
  }
  render(data.share);
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  openShare(document.querySelector('#sharePassword').value).catch((error) => {
    message.textContent = error.message;
  });
});

openShare().catch((error) => {
  access.querySelector('h1').textContent = '无法打开分享';
  message.textContent = error.message;
});
