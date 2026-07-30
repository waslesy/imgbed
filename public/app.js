const state = {
  token: sessionStorage.getItem('imgbed_token') || '',
  header: 'Authorization',
  scheme: 'Bearer',
  view: 'active',
  page: 1,
  pageSize: 30,
  total: 0,
  items: [],
  selected: new Set(),
  status: null,
  paletteSeed: null,
  latestImage: null,
  lastUploadedImages: [],
  detailsImage: null,
  albumCreateContext: 'manager',
  albumPreviews: new Map(),
  albumCovers: {},
  albumOrder: [],
  coverAlbumId: null,
  paletteSourcePage: 1,
  paletteSourcePageSize: 20,
  paletteSourceTotal: 0,
  paletteSourceQuery: '',
  albums: [],
  tags: [],
  shares: [],
  lastSelectedIndex: null,
  filters: {
    type: '',
    dateFrom: '',
    dateTo: '',
    minSize: '',
    albumId: '',
    tag: '',
    sort: 'newest',
    untagged: false,
  },
};

const DEFAULT_PALETTE_SEED = '#6750a4';
const $ = (selector) => document.querySelector(selector);
const loginView = $('#loginView');
const appView = $('#appView');
const gallery = $('#gallery');
let searchTimer;
let searchSuggestionIndex = 0;
let toastTimer;
let uploadPanelTimer;
let imagesRequestSequence = 0;
const floatingMenuTimers = new WeakMap();
let masonryFrame;
let heavyDialogScrollY = 0;
const masonryObserver =
  'ResizeObserver' in window
    ? new ResizeObserver((entries) => {
        cancelAnimationFrame(masonryFrame);
        masonryFrame = requestAnimationFrame(() => {
          for (const entry of entries) {
            const height = entry.target.getBoundingClientRect().height;
            entry.target.style.gridRowEnd = `span ${Math.ceil(height + 18)}`;
          }
        });
      })
    : null;

function activeSearchSyntax() {
  const input = $('#searchInput');
  const cursor = input.selectionStart ?? input.value.length;
  const beforeCursor = input.value.slice(0, cursor);
  const match = /(?:^|\s)(\/[^\s]*)$/.exec(beforeCursor);
  if (!match?.[1]) return null;
  return {
    token: match[1],
    start: cursor - match[1].length,
    end: cursor,
  };
}

function searchSyntaxOptions(token) {
  const normalized = token.toLowerCase();
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const day = `${month}-${String(now.getDate()).padStart(2, '0')}`;
  const commands = [
    { value: '/type:', label: '图片格式', supporting: 'PNG、JPG、GIF、WebP 或 AVIF' },
    { value: '/tag:', label: '图片标签', supporting: '按已有标签筛选图片' },
    { value: `/date:${month}`, label: '本月上传', supporting: '也可以继续输入具体日期' },
    { value: '/size:>5mb', label: '大于指定体积', supporting: '支持 B、KB、MB、GB' },
    { value: '/size:<800kb', label: '小于指定体积', supporting: '支持 B、KB、MB、GB' },
  ];
  if (normalized === '/') return commands;
  if (normalized !== '/type:' && '/type:'.startsWith(normalized)) return commands.slice(0, 1);
  if (normalized.startsWith('/type:')) {
    return ['png', 'jpg', 'gif', 'webp', 'avif']
      .map((type) => ({
        value: `/type:${type}`,
        label: `${type.toUpperCase()} 图片`,
        supporting: '按图片格式筛选',
      }))
      .filter((option) => option.value.startsWith(normalized));
  }
  if (normalized !== '/tag:' && '/tag:'.startsWith(normalized)) return commands.slice(1, 2);
  if (normalized.startsWith('/tag:')) {
    return state.tags
      .map((tag) => ({
        value: `/tag:${tag.name}`,
        label: tag.name,
        supporting: `${tag.count} 张图片`,
      }))
      .filter((option) => option.value.toLowerCase().startsWith(normalized));
  }
  if (normalized !== '/date:' && '/date:'.startsWith(normalized)) return commands.slice(2, 3);
  if (normalized.startsWith('/date:')) {
    return [
      { value: `/date:${month}`, label: '本月上传', supporting: '按上传月份筛选' },
      { value: `/date:${day}`, label: '今天上传', supporting: '按上传日期筛选' },
    ].filter((option) => option.value.startsWith(normalized));
  }
  if ('/size:'.startsWith(normalized)) return commands.slice(3);
  if (normalized.startsWith('/size:>')) {
    return ['1mb', '5mb', '10mb']
      .map((size) => ({
        value: `/size:>${size}`,
        label: `大于 ${size.toUpperCase()}`,
        supporting: '设置最小文件体积',
      }))
      .filter((option) => option.value.startsWith(normalized));
  }
  if (normalized.startsWith('/size:<')) {
    return ['500kb', '800kb', '1mb', '5mb']
      .map((size) => ({
        value: `/size:<${size}`,
        label: `小于 ${size.toUpperCase()}`,
        supporting: '设置最大文件体积',
      }))
      .filter((option) => option.value.startsWith(normalized));
  }
  return commands.filter((option) => option.value.startsWith(normalized));
}

function setSearchSyntaxSelection(index) {
  const options = [...document.querySelectorAll('.search-syntax-option')];
  if (!options.length) return;
  searchSuggestionIndex = (index + options.length) % options.length;
  options.forEach((option, optionIndex) => {
    const selected = optionIndex === searchSuggestionIndex;
    option.setAttribute('aria-selected', String(selected));
    if (selected) {
      $('#searchInput').setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  });
}

function closeSearchSyntaxMenu() {
  const menu = $('#searchSyntaxMenu');
  menu.hidden = true;
  menu.replaceChildren();
  $('#searchInput').setAttribute('aria-expanded', 'false');
  $('#searchInput').removeAttribute('aria-activedescendant');
}

function applySearchSyntax(value) {
  const input = $('#searchInput');
  const context = activeSearchSyntax();
  if (!context) return;
  input.setRangeText(value, context.start, context.end, 'end');
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function renderSearchSyntaxMenu() {
  const context = activeSearchSyntax();
  const menu = $('#searchSyntaxMenu');
  if (!context) {
    closeSearchSyntaxMenu();
    return false;
  }
  const options = searchSyntaxOptions(context.token);
  if (!options.length) {
    closeSearchSyntaxMenu();
    return false;
  }
  menu.replaceChildren();
  options.forEach((option, index) => {
    const button = document.createElement('button');
    button.className = 'search-syntax-option ripple-target';
    button.type = 'button';
    button.id = `searchSyntaxOption${index}`;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(index === 0));
    const syntax = document.createElement('code');
    syntax.textContent = option.value;
    const copy = document.createElement('span');
    const label = document.createElement('strong');
    label.textContent = option.label;
    const supporting = document.createElement('small');
    supporting.textContent = option.supporting;
    copy.append(label, supporting);
    button.append(syntax, copy);
    button.addEventListener('pointerdown', (event) => event.preventDefault());
    button.addEventListener('click', () => applySearchSyntax(option.value));
    bindRipple(button);
    menu.append(button);
  });
  searchSuggestionIndex = 0;
  menu.hidden = false;
  $('#searchInput').setAttribute('aria-expanded', 'true');
  $('#searchInput').setAttribute('aria-activedescendant', 'searchSyntaxOption0');
  return true;
}

function incompleteSearchSyntax() {
  const token = activeSearchSyntax()?.token.toLowerCase();
  if (!token) return false;
  return (
    token === '/' ||
    '/type:'.startsWith(token) ||
    '/tag:'.startsWith(token) ||
    '/date:'.startsWith(token) ||
    '/size:'.startsWith(token) ||
    token === '/size:>' ||
    token === '/size:<'
  );
}

function storedThemeMode() {
  try {
    const mode = localStorage.getItem('imgbed_theme');
    return ['system', 'light', 'dark'].includes(mode) ? mode : 'system';
  } catch {
    return 'system';
  }
}

function systemTheme() {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function storedPaletteSeed() {
  try {
    return localStorage.getItem('imgbed_palette_seed') || DEFAULT_PALETTE_SEED;
  } catch {
    return DEFAULT_PALETTE_SEED;
  }
}

function storedAlbumCovers() {
  try {
    const covers = JSON.parse(localStorage.getItem('imgbed_album_covers') || '{}');
    return covers && typeof covers === 'object' && !Array.isArray(covers) ? covers : {};
  } catch {
    return {};
  }
}

function persistAlbumCovers() {
  try {
    localStorage.setItem('imgbed_album_covers', JSON.stringify(state.albumCovers));
  } catch {
    // Album cover preferences are optional when storage is unavailable.
  }
}

function storedAlbumOrder() {
  try {
    const order = JSON.parse(localStorage.getItem('imgbed_album_order') || '[]');
    return Array.isArray(order) ? order.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function persistAlbumOrder() {
  try {
    localStorage.setItem('imgbed_album_order', JSON.stringify(state.albumOrder));
  } catch {
    // Album ordering is optional when storage is unavailable.
  }
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function normalizeHue(value) {
  return ((value % 360) + 360) % 360;
}

function normalizeHex(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(value || '');
  return match ? `#${match[1].toLowerCase()}` : DEFAULT_PALETTE_SEED;
}

function hexToHsl(hex) {
  const value = Number.parseInt(normalizeHex(hex).slice(1), 16);
  const red = ((value >> 16) & 255) / 255;
  const green = ((value >> 8) & 255) / 255;
  const blue = (value & 255) / 255;
  const maximum = Math.max(red, green, blue);
  const minimum = Math.min(red, green, blue);
  const lightness = (maximum + minimum) / 2;
  const delta = maximum - minimum;
  if (!delta) return { hue: 0, saturation: 0, lightness: lightness * 100 };
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  let hue;
  if (maximum === red) hue = 60 * (((green - blue) / delta) % 6);
  else if (maximum === green) hue = 60 * ((blue - red) / delta + 2);
  else hue = 60 * ((red - green) / delta + 4);
  return {
    hue: normalizeHue(hue),
    saturation: saturation * 100,
    lightness: lightness * 100,
  };
}

function rgbToHsl(red, green, blue) {
  return hexToHsl(
    `#${[red, green, blue]
      .map((channel) => Math.round(channel).toString(16).padStart(2, '0'))
      .join('')}`,
  );
}

function hsl(hue, saturation, lightness) {
  return `hsl(${Math.round(normalizeHue(hue))} ${Math.round(saturation)}% ${Math.round(lightness)}%)`;
}

function paletteRoles(seed, dark) {
  const { hue, saturation } = hexToHsl(seed);
  const primarySaturation = clamp(saturation * 0.9, 34, 72);
  const secondaryHue = normalizeHue(hue - 5);
  const secondarySaturation = clamp(primarySaturation * 0.34, 16, 28);
  const tertiaryHue = normalizeHue(hue + 55);
  const tertiarySaturation = clamp(primarySaturation * 0.58, 28, 48);
  if (dark) {
    return {
      '--md-sys-color-primary': hsl(hue, primarySaturation, 80),
      '--md-sys-color-on-primary': hsl(hue, primarySaturation, 20),
      '--md-sys-color-primary-container': hsl(hue, primarySaturation, 30),
      '--md-sys-color-on-primary-container': hsl(hue, primarySaturation, 90),
      '--md-sys-color-secondary': hsl(secondaryHue, secondarySaturation, 80),
      '--md-sys-color-on-secondary': hsl(secondaryHue, secondarySaturation, 20),
      '--md-sys-color-secondary-container': hsl(secondaryHue, secondarySaturation, 30),
      '--md-sys-color-on-secondary-container': hsl(secondaryHue, secondarySaturation, 90),
      '--md-sys-color-tertiary': hsl(tertiaryHue, tertiarySaturation, 80),
      '--md-sys-color-on-tertiary': hsl(tertiaryHue, tertiarySaturation, 20),
      '--md-sys-color-tertiary-container': hsl(tertiaryHue, tertiarySaturation, 30),
      '--md-sys-color-on-tertiary-container': hsl(tertiaryHue, tertiarySaturation, 90),
      '--md-sys-color-background': hsl(hue, 10, 7),
      '--md-sys-color-on-background': hsl(hue, 10, 90),
      '--md-sys-color-surface': hsl(hue, 10, 7),
      '--md-sys-color-on-surface': hsl(hue, 10, 90),
      '--md-sys-color-surface-variant': hsl(hue, 12, 30),
      '--md-sys-color-on-surface-variant': hsl(hue, 10, 80),
      '--md-sys-color-surface-container-lowest': hsl(hue, 10, 5),
      '--md-sys-color-surface-container-low': hsl(hue, 10, 10),
      '--md-sys-color-surface-container': hsl(hue, 10, 13),
      '--md-sys-color-surface-container-high': hsl(hue, 10, 17),
      '--md-sys-color-surface-container-highest': hsl(hue, 10, 21),
      '--md-sys-color-outline': hsl(hue, 8, 58),
      '--md-sys-color-outline-variant': hsl(hue, 10, 30),
      '--md-sys-color-inverse-surface': hsl(hue, 10, 90),
      '--md-sys-color-inverse-on-surface': hsl(hue, 10, 20),
    };
  }
  return {
    '--md-sys-color-primary': hsl(hue, primarySaturation, 40),
    '--md-sys-color-on-primary': '#ffffff',
    '--md-sys-color-primary-container': hsl(hue, primarySaturation, 90),
    '--md-sys-color-on-primary-container': hsl(hue, primarySaturation, 10),
    '--md-sys-color-secondary': hsl(secondaryHue, secondarySaturation, 40),
    '--md-sys-color-on-secondary': '#ffffff',
    '--md-sys-color-secondary-container': hsl(secondaryHue, secondarySaturation, 90),
    '--md-sys-color-on-secondary-container': hsl(secondaryHue, secondarySaturation, 10),
    '--md-sys-color-tertiary': hsl(tertiaryHue, tertiarySaturation, 40),
    '--md-sys-color-on-tertiary': '#ffffff',
    '--md-sys-color-tertiary-container': hsl(tertiaryHue, tertiarySaturation, 90),
    '--md-sys-color-on-tertiary-container': hsl(tertiaryHue, tertiarySaturation, 10),
    '--md-sys-color-background': hsl(hue, 18, 99),
    '--md-sys-color-on-background': hsl(hue, 10, 10),
    '--md-sys-color-surface': hsl(hue, 18, 99),
    '--md-sys-color-on-surface': hsl(hue, 10, 10),
    '--md-sys-color-surface-variant': hsl(hue, 12, 90),
    '--md-sys-color-on-surface-variant': hsl(hue, 10, 30),
    '--md-sys-color-surface-container-lowest': '#ffffff',
    '--md-sys-color-surface-container-low': hsl(hue, 18, 97),
    '--md-sys-color-surface-container': hsl(hue, 16, 95),
    '--md-sys-color-surface-container-high': hsl(hue, 14, 92),
    '--md-sys-color-surface-container-highest': hsl(hue, 12, 90),
    '--md-sys-color-outline': hsl(hue, 8, 46),
    '--md-sys-color-outline-variant': hsl(hue, 10, 80),
    '--md-sys-color-inverse-surface': hsl(hue, 10, 20),
    '--md-sys-color-inverse-on-surface': hsl(hue, 10, 95),
  };
}

function applyPaletteSeed(seed, persist = true) {
  const normalized = normalizeHex(seed);
  state.paletteSeed = normalized;
  const dark = document.documentElement.dataset.theme === 'dark';
  for (const [role, value] of Object.entries(paletteRoles(normalized, dark))) {
    document.documentElement.style.setProperty(role, value);
  }
  if (persist) {
    try {
      localStorage.setItem('imgbed_palette_seed', normalized);
    } catch {
      // Palette persistence is optional when storage is unavailable.
    }
  }
  document.querySelectorAll('.palette-swatch').forEach((swatch) => {
    swatch.classList.toggle('selected', swatch.dataset.seed === normalized);
  });
  const status = $('#paletteStatus');
  if (status) {
    const strong = document.createElement('strong');
    strong.textContent = normalized.toUpperCase();
    status.replaceChildren('当前种子色 ', strong);
  }
}

function applyTheme(mode) {
  const theme = mode === 'system' ? systemTheme() : mode;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.themeMode = mode;
  applyPaletteSeed(state.paletteSeed || storedPaletteSeed(), false);
  const labels = {
    system: '跟随系统',
    light: '亮色模式',
    dark: '暗色模式',
  };
  const icons = {
    system: 'system-mode',
    light: 'light-mode',
    dark: 'dark-mode',
  };
  $('#themeIconUse').setAttribute('href', `/icons.svg#${icons[mode]}`);
  $('#themeButton').setAttribute('aria-label', `主题：${labels[mode]}`);
  $('#themeButton').title = `主题：${labels[mode]}`;
  document.querySelectorAll('[data-theme-mode]').forEach((option) => {
    option.setAttribute('aria-checked', String(option.dataset.themeMode === mode));
  });
  document.querySelector('meta[name="theme-color"]').content =
    theme === 'dark' ? '#141218' : '#fffbfe';
}

async function runViewTransition(update, kind = 'content') {
  if (
    !document.startViewTransition ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return update();
  }
  const className = `${kind}-transition`;
  document.documentElement.classList.add(className);
  const transition = document.startViewTransition(update);
  void transition.finished.then(
    () => document.documentElement.classList.remove(className),
    () => document.documentElement.classList.remove(className),
  );
  return transition.updateCallbackDone;
}

async function selectThemeMode(mode) {
  await runViewTransition(() => {
    applyTheme(mode);
    try {
      localStorage.setItem('imgbed_theme', mode);
    } catch {
      // Theme persistence is optional when storage is unavailable.
    }
  }, 'theme');
}

function setFloatingMenu(menu, trigger, open, focusSelected = false) {
  clearTimeout(floatingMenuTimers.get(menu));
  if (open) {
    document.querySelectorAll('.floating-menu').forEach((otherMenu) => {
      if (otherMenu !== menu) {
        const otherTrigger = $(`[aria-controls="${otherMenu.id}"]`);
        setFloatingMenu(otherMenu, otherTrigger, false);
      }
    });
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => {
      menu.classList.add('open');
      if (focusSelected) {
        menu.querySelector('[aria-checked="true"]')?.focus();
      }
    });
    return;
  }
  menu.classList.remove('open');
  trigger?.setAttribute('aria-expanded', 'false');
  const timer = setTimeout(() => {
    if (!menu.classList.contains('open')) menu.hidden = true;
  }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 190);
  floatingMenuTimers.set(menu, timer);
}

function closeFloatingMenus() {
  document.querySelectorAll('.floating-menu').forEach((menu) => {
    setFloatingMenu(menu, $(`[aria-controls="${menu.id}"]`), false);
  });
  $('#storageStrategyForm')?.classList.remove('storage-menu-open');
  $('#storageDriverMenu')?.classList.remove('opens-up');
}

function syncHeavyDialogScrollLock() {
  const locked = ['settingsDialog', 'storageStrategiesDialog']
    .some((id) => $(`#${id}`)?.open);
  if (locked === document.body.classList.contains('heavy-dialog-open')) return;
  if (locked) {
    heavyDialogScrollY = window.scrollY;
    document.body.style.setProperty('--heavy-dialog-scroll-offset', `-${heavyDialogScrollY}px`);
    document.body.classList.add('heavy-dialog-open');
    return;
  }
  document.body.classList.remove('heavy-dialog-open');
  document.body.style.removeProperty('--heavy-dialog-scroll-offset');
  window.scrollTo(0, heavyDialogScrollY);
}

function openHeavyDialog(dialog) {
  dialog.showModal();
  syncHeavyDialogScrollLock();
}

function syncSortControl() {
  const select = $('#sortSelect');
  const selected = select.options[select.selectedIndex];
  const label = selected?.textContent || '最新上传';
  $('#sortLabel').textContent = label;
  $('#sortButton').setAttribute('aria-label', `图片排序：${label}`);
  document.querySelectorAll('[data-sort-value]').forEach((option) => {
    option.setAttribute('aria-checked', String(option.dataset.sortValue === select.value));
  });
}

function authValue() {
  return state.scheme ? `${state.scheme} ${state.token}` : state.token;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set(state.header, authValue());
  if (options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(`/api/v1${path}`, { ...options, headers });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() : null;
  if (!response.ok) {
    if (response.status === 401) logout(false);
    throw new Error(data?.error?.message || `HTTP ${response.status}`);
  }
  return data;
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 2400);
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

function formatDate(value) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

function formatDuration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  return `${Math.max(1, minutes)} 分钟`;
}

function displayImageUrl(image) {
  const url = new URL(image.url, location.href);
  url.searchParams.set('imgbed-state', image.archived ? 'archived' : 'active');
  return url.toString();
}

function displayThumbnailUrl(image) {
  const url = new URL(image.thumbnailUrl, location.href);
  url.searchParams.set('imgbed-state', image.archived ? 'archived' : 'active');
  return url.toString();
}

async function copy(text, message = '已复制') {
  await navigator.clipboard.writeText(text);
  toast(message);
}

function rgbToHex(red, green, blue) {
  return `#${[red, green, blue]
    .map((channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0'))
    .join('')}`;
}

async function extractSeedFromImage(imageView) {
  const imageUrl = new URL(imageView.url, location.href);
  const source = `${imageUrl.pathname}${imageUrl.search}`;
  const image = new Image();
  image.decoding = 'async';
  image.src = source;
  await image.decode();

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('当前浏览器不支持图片取色');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const buckets = new Map();

  for (let index = 0; index < pixels.length; index += 16) {
    const alpha = pixels[index + 3];
    if (alpha < 180) continue;
    const red = pixels[index];
    const green = pixels[index + 1];
    const blue = pixels[index + 2];
    const color = rgbToHsl(red, green, blue);
    if (color.lightness < 8 || color.lightness > 94) continue;
    const hueBin = Math.round(color.hue / 15) % 24;
    const saturationBin = Math.min(3, Math.floor(color.saturation / 25));
    const lightnessBin = Math.min(3, Math.floor(color.lightness / 25));
    const key = `${hueBin}-${saturationBin}-${lightnessBin}`;
    const bucket = buckets.get(key) || { score: 0, red: 0, green: 0, blue: 0, count: 0 };
    const weight = 0.3 + color.saturation / 100;
    bucket.score += weight;
    bucket.red += red;
    bucket.green += green;
    bucket.blue += blue;
    bucket.count += 1;
    buckets.set(key, bucket);
  }

  const winner = [...buckets.values()].sort((left, right) => right.score - left.score)[0];
  if (!winner?.count) throw new Error('没有从图片中识别到合适的主色');
  return rgbToHex(
    winner.red / winner.count,
    winner.green / winner.count,
    winner.blue / winner.count,
  );
}

async function applyPaletteFromImage(imageView, option) {
  const status = $('#paletteSourceStatus');
  status.textContent = `正在分析「${imageView.name}」…`;
  status.classList.remove('hidden');
  option.classList.add('loading');
  try {
    const seed = await extractSeedFromImage(imageView);
    await runViewTransition(() => applyPaletteSeed(seed), 'theme');
    $('#paletteSourceDialog').close();
    toast(`已从「${imageView.name}」生成动态配色`);
  } catch (error) {
    status.textContent = error.message;
    applyPaletteSeed(state.paletteSeed || DEFAULT_PALETTE_SEED, false);
  } finally {
    option.classList.remove('loading');
  }
}

function renderPaletteSources(items) {
  const grid = $('#paletteSourceGrid');
  grid.replaceChildren();
  $('#paletteSourceEmpty').classList.toggle('hidden', items.length > 0);
  grid.classList.toggle('hidden', items.length === 0);
  for (const imageView of items) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'palette-source-option ripple-target';
    option.setAttribute('aria-label', `使用 ${imageView.name} 取色`);
    const preview = document.createElement('img');
    preview.src = displayThumbnailUrl(imageView);
    preview.alt = '';
    preview.loading = 'lazy';
    const name = document.createElement('span');
    name.textContent = imageView.name;
    option.append(preview, name);
    option.addEventListener('click', () => {
      applyPaletteFromImage(imageView, option).catch((error) => {
        $('#paletteSourceStatus').textContent = error.message;
        $('#paletteSourceStatus').classList.remove('hidden');
      });
    });
    bindRipple(option);
    grid.append(option);
  }
}

async function loadPaletteSources() {
  const params = new URLSearchParams({
    page: String(state.paletteSourcePage),
    pageSize: String(state.paletteSourcePageSize),
    archived: 'false',
    sort: 'newest',
  });
  if (state.paletteSourceQuery) params.set('q', state.paletteSourceQuery);
  const data = await api(`/images?${params}`);
  state.paletteSourceTotal = data.total;
  const pages = Math.max(1, Math.ceil(data.total / state.paletteSourcePageSize));
  state.paletteSourcePage = Math.min(state.paletteSourcePage, pages);
  $('#paletteSourcePageInfo').textContent = `${state.paletteSourcePage} / ${pages}`;
  $('#paletteSourcePrevious').disabled = state.paletteSourcePage <= 1;
  $('#paletteSourceNext').disabled = state.paletteSourcePage >= pages;
  $('#paletteSourceStatus').classList.add('hidden');
  renderPaletteSources(data.items);
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

function makeRipple(event) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const target = event.currentTarget;
  const rect = target.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  const ripple = document.createElement('span');
  ripple.className = 'ripple';
  ripple.style.width = ripple.style.height = `${size}px`;
  ripple.style.left = `${event.clientX - rect.left - size / 2}px`;
  ripple.style.top = `${event.clientY - rect.top - size / 2}px`;
  target.append(ripple);
  ripple.addEventListener('animationend', () => ripple.remove());
}

function bindRipple(element) {
  if (element.dataset.rippleBound) return;
  element.dataset.rippleBound = 'true';
  element.addEventListener('pointerdown', makeRipple);
}

function button(iconName, title, handler, danger = false) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `icon-button ripple-target${danger ? ' danger-icon' : ''}`;
  element.title = title;
  element.setAttribute('aria-label', title);
  element.append(createIconForButton(iconName));
  element.addEventListener('click', (event) => {
    event.stopPropagation();
    handler();
  });
  bindRipple(element);
  return element;
}

function createIconForButton(name) {
  return icon(name.replaceAll('_', '-'));
}

function render() {
  masonryObserver?.disconnect();
  gallery.replaceChildren();
  $('#emptyState').classList.toggle('hidden', state.items.length > 0);
  for (const [imageIndex, image] of state.items.entries()) {
    const card = document.createElement('article');
    card.className = 'card';
    card.classList.toggle('selected', state.selected.has(image.id));

    const imageWrap = document.createElement('div');
    imageWrap.className = 'image-wrap';
    imageWrap.addEventListener('click', () => preview(image));

    const img = document.createElement('img');
    img.src = displayThumbnailUrl(image);
    img.alt = image.name;
    img.loading = 'lazy';
    if (image.width && image.height) {
      img.width = image.width;
      img.height = image.height;
    }
    img.addEventListener(
      'error',
      () => {
        if (img.dataset.originalFallback) return;
        img.dataset.originalFallback = 'true';
        img.src = displayImageUrl(image);
      },
      { once: true },
    );
    imageWrap.append(img);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'select-image';
    checkbox.checked = state.selected.has(image.id);
    checkbox.setAttribute('aria-label', `选择 ${image.name}`);
    let shiftPressed = false;
    checkbox.addEventListener('click', (event) => {
      shiftPressed = event.shiftKey;
      event.stopPropagation();
    });
    checkbox.addEventListener('change', () => {
      if (shiftPressed && state.lastSelectedIndex !== null) {
        const start = Math.min(state.lastSelectedIndex, imageIndex);
        const end = Math.max(state.lastSelectedIndex, imageIndex);
        for (let index = start; index <= end; index += 1) {
          const item = state.items[index];
          if (!item) continue;
          checkbox.checked ? state.selected.add(item.id) : state.selected.delete(item.id);
        }
        state.lastSelectedIndex = imageIndex;
        render();
        return;
      }
      checkbox.checked ? state.selected.add(image.id) : state.selected.delete(image.id);
      state.lastSelectedIndex = imageIndex;
      card.classList.toggle('selected', checkbox.checked);
      renderSelection();
    });
    imageWrap.append(checkbox);

    if (image.archived) {
      const badge = document.createElement('span');
      badge.className = 'archive-badge';
      badge.textContent = '已归档';
      imageWrap.append(badge);
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    actions.append(
      button('code', '复制 Markdown', () => copy(image.markdown, '已复制 Markdown')),
      button('link', '复制链接', () => copy(image.url, '已复制链接')),
      button('edit', '详情与重命名', () => openDetails(image)),
      button(image.archived ? 'unarchive' : 'archive', image.archived ? '取消归档' : '归档', () => toggleArchive(image)),
      button('delete', '删除', () => deleteOne(image), true),
    );
    imageWrap.append(actions);

    const body = document.createElement('div');
    body.className = 'card-body';
    const kicker = document.createElement('div');
    kicker.className = 'card-kicker';
    const type = document.createElement('span');
    type.textContent = image.mimeType.split('/')[1]?.toUpperCase() || 'IMAGE';
    const status = document.createElement('span');
    status.textContent = image.archived ? 'ARCHIVED' : 'READY';
    kicker.append(type, status);
    const name = document.createElement('div');
    name.className = 'card-name';
    name.title = image.name;
    name.textContent = image.name;
    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const size = document.createElement('span');
    size.textContent = formatBytes(image.size);
    const date = document.createElement('span');
    date.textContent = formatDate(image.createdAt);
    meta.append(size, date);
    body.append(kicker, name, meta);
    card.append(imageWrap, body, actions);
    gallery.append(card);
    if (masonryObserver) {
      masonryObserver.observe(card);
    } else {
      card.style.marginBottom = '18px';
    }
  }
  const query = $('#searchInput').value.trim();
  const emptyTitle = $('#emptyState h2');
  const emptyCopy = $('#emptyState p');
  if (query) {
    emptyTitle.textContent = '没有匹配的图片';
    emptyCopy.textContent = '换一个关键词试试。';
  } else if (state.view === 'archived') {
    emptyTitle.textContent = '还没有归档图片';
    emptyCopy.textContent = '归档后的图片会集中显示在这里。';
  } else {
    emptyTitle.textContent = '还没有图片';
    emptyCopy.textContent = '上传第一张图片，建立你的创作资产库。';
  }
  renderSelection();
  renderPagination();
}

function renderSelection() {
  $('#selectionBar').classList.toggle('hidden', state.selected.size === 0);
  $('#selectedCount').textContent = String(state.selected.size);
  $('#archiveSelectedLabel').textContent =
    state.view === 'archived' ? '取消归档' : '归档';
  $('#archiveSelectedButton use').setAttribute(
    'href',
    `/icons.svg#${state.view === 'archived' ? 'unarchive' : 'archive'}`,
  );
}

function renderPagination() {
  const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
  $('#pagination').classList.toggle('hidden', state.total <= state.pageSize);
  $('#pageInfo').textContent = `${state.page} / ${pages}`;
  $('#previousPage').disabled = state.page <= 1;
  $('#nextPage').disabled = state.page >= pages;
}

function preview(image) {
  $('#previewImage').src = displayImageUrl(image);
  $('#previewImage').alt = image.name;
  $('#previewName').textContent = image.name;
  $('#previewDialog').showModal();
}

function openDetails(image) {
  state.detailsImage = image;
  $('#detailsPreview').src = displayImageUrl(image);
  $('#detailsPreview').alt = image.name;
  $('#detailsNameInput').value = image.name;
  $('#detailsMime').textContent = image.mimeType;
  $('#detailsSize').textContent = formatBytes(image.size);
  $('#detailsDimensions').textContent =
    image.width && image.height ? `${image.width} × ${image.height} px` : '未知';
  $('#detailsAspectRatio').textContent = image.aspectRatio || '未知';
  $('#detailsDate').textContent = new Date(image.createdAt).toLocaleString('zh-CN');
  $('#detailsId').textContent = image.id;
  $('#detailsHash').textContent = image.sha256 || '未知';
  $('#detailsPrivacy').textContent = image.hasGps
    ? '包含 EXIF 与 GPS 位置信息'
    : image.hasExif
      ? '包含 EXIF，不含 GPS 坐标'
      : '未检测到 EXIF/GPS';
  $('#detailsUrl').textContent = image.url;
  $('#detailsMarkdown').textContent = image.markdown;
  $('#detailsHtml').textContent = image.html;
  $('#detailsBbcode').textContent = image.bbcode;
  $('#detailsDownload').href = `${image.url}?download=1`;
  $('#detailsTagsInput').value = image.tags.map((tag) => tag.name).join(', ');
  renderAlbumChoices(image.albums.map((album) => album.id));
  $('#detailsDialog').showModal();
}

async function loadImages() {
  const requestSequence = ++imagesRequestSequence;
  const query = $('#searchInput').value.trim();
  const params = new URLSearchParams({
    page: String(state.page),
    pageSize: String(state.pageSize),
    archived: String(state.view === 'archived'),
  });
  if (query) params.set('q', query);
  if (state.filters.type) params.set('type', state.filters.type);
  if (state.filters.dateFrom) {
    const inclusiveStart = new Date(`${state.filters.dateFrom}T00:00:00`);
    params.set('dateFrom', inclusiveStart.toISOString());
  }
  if (state.filters.dateTo) {
    const inclusiveEnd = new Date(`${state.filters.dateTo}T00:00:00`);
    inclusiveEnd.setDate(inclusiveEnd.getDate() + 1);
    params.set('dateTo', inclusiveEnd.toISOString());
  }
  if (state.filters.minSize) params.set('minSize', state.filters.minSize);
  if (state.filters.albumId) params.set('albumId', state.filters.albumId);
  if (state.filters.tag) params.set('tag', state.filters.tag);
  if (state.filters.untagged) params.set('untagged', 'true');
  params.set('sort', state.filters.sort);
  const data = await api(`/images?${params}`);
  if (requestSequence !== imagesRequestSequence) return;
  state.items = data.items;
  state.total = data.total;
  if (state.view === 'active' && data.items[0]) state.latestImage = data.items[0];
  state.selected.clear();
  state.lastSelectedIndex = null;
  render();
}

function renderAlbumChoices(selectedIds = []) {
  const selected = new Set(selectedIds);
  const hasAlbums = state.albums.length > 0;
  const choices = $('#detailsAlbumChoices');
  choices.replaceChildren(
    ...state.albums.map((album) => {
      const label = document.createElement('label');
      label.className = 'album-choice';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = album.id;
      input.checked = selected.has(album.id);
      const copy = document.createElement('span');
      const name = document.createElement('strong');
      name.textContent = album.name;
      const count = document.createElement('small');
      count.textContent = `${album.count} 张图片`;
      copy.append(name, count);
      label.append(input, copy);
      return label;
    }),
  );
  choices.classList.toggle('hidden', !hasAlbums);
  $('#detailsAlbumsEmpty').classList.toggle('hidden', hasAlbums);
}

function renderFilterOptions() {
  const albumFilter = $('#albumFilter');
  const currentAlbum = albumFilter.value;
  albumFilter.replaceChildren(new Option('全部相册', ''));
  for (const album of state.albums) {
    albumFilter.add(new Option(`${album.name} (${album.count})`, album.id));
  }
  albumFilter.value = currentAlbum;
  const tagFilter = $('#tagFilter');
  const currentTag = tagFilter.value;
  tagFilter.replaceChildren(new Option('全部标签', ''));
  for (const tag of state.tags) tagFilter.add(new Option(`${tag.name} (${tag.count})`, tag.name));
  tagFilter.value = currentTag;
}

async function loadOrganization() {
  const [albumsData, tagsData] = await Promise.all([api('/albums'), api('/tags')]);
  state.albums = albumsData.albums;
  state.tags = tagsData.tags;
  renderFilterOptions();
}

function albumImages(albumId) {
  return state.albumPreviews.get(albumId) || [];
}

function createAlbumCover(album) {
  const images = albumImages(album.id);
  const preferredId = state.albumCovers[album.id];
  const preferred = images.find((image) => image.id === preferredId);
  const visibleImages = preferred ? [preferred] : images.slice(0, 4);
  const cover = document.createElement('div');
  cover.className = `album-cover${visibleImages.length === 1 ? ' single' : ''}`;
  if (!visibleImages.length) {
    const empty = document.createElement('span');
    empty.className = 'album-cover-empty';
    empty.append(icon('folder'));
    cover.append(empty);
    return cover;
  }
  for (const image of visibleImages) {
    const preview = document.createElement('img');
    preview.src = displayThumbnailUrl(image);
    preview.alt = '';
    preview.loading = 'lazy';
    preview.addEventListener(
      'error',
      () => {
        if (preview.dataset.originalFallback) return;
        preview.dataset.originalFallback = 'true';
        preview.src = displayImageUrl(image);
      },
      { once: true },
    );
    cover.append(preview);
  }
  return cover;
}

function orderedAlbums() {
  const positions = new Map(state.albumOrder.map((id, index) => [id, index]));
  return [...state.albums].sort((left, right) => {
    const leftPosition = positions.get(left.id);
    const rightPosition = positions.get(right.id);
    if (leftPosition === undefined && rightPosition === undefined) return 0;
    if (leftPosition === undefined) return 1;
    if (rightPosition === undefined) return -1;
    return leftPosition - rightPosition;
  });
}

function bindAlbumReorder(card, handle) {
  let holdTimer;
  let layoutFrame;
  let dragging = false;
  let pointerId;
  let pointerStart = null;
  let pointerLatest = null;
  let dragOffset = null;
  let placeholder = null;
  let originalOrder = [];
  const gallery = $('#albumsGallery');

  const sortableCards = () =>
    [...gallery.querySelectorAll(':scope > .album-card:not(.dragging)')];

  const clearShiftStyles = () => {
    cancelAnimationFrame(layoutFrame);
    sortableCards().forEach((element) => {
      element.style.transition = 'none';
      element.style.transform = 'none';
    });
    void gallery.offsetWidth;
    sortableCards().forEach((element) => {
      element.style.removeProperty('transition');
      element.style.removeProperty('transform');
    });
  };

  const movePlaceholder = (reference) => {
    if (reference === placeholder) return;
    cancelAnimationFrame(layoutFrame);
    const cards = sortableCards();
    const positions = new Map(cards.map((element) => [element, element.getBoundingClientRect()]));
    cards.forEach((element) => {
      element.style.transition = 'none';
      element.style.transform = 'none';
    });
    gallery.insertBefore(placeholder, reference);
    for (const element of cards) {
      const previous = positions.get(element);
      const current = element.getBoundingClientRect();
      const offsetX = previous.left - current.left;
      const offsetY = previous.top - current.top;
      if (!offsetX && !offsetY) continue;
      element.style.transform = `translate3d(${offsetX}px, ${offsetY}px, 0)`;
    }
    void gallery.offsetWidth;
    layoutFrame = requestAnimationFrame(() => {
      cards.forEach((element) => {
        element.style.removeProperty('transition');
        element.style.removeProperty('transform');
      });
    });
  };

  const nearestAlbumCard = (clientX, clientY) => {
    const direct = document
      .elementFromPoint(clientX, clientY)
      ?.closest('.album-card:not(.dragging)');
    if (direct?.parentElement === gallery) return direct;
    const galleryBounds = gallery.getBoundingClientRect();
    if (
      clientX < galleryBounds.left - 48 ||
      clientX > galleryBounds.right + 48 ||
      clientY < galleryBounds.top - 48 ||
      clientY > galleryBounds.bottom + 48
    ) {
      return null;
    }
    return sortableCards().reduce(
      (nearest, element) => {
        const bounds = element.getBoundingClientRect();
        const distanceX = Math.max(bounds.left - clientX, 0, clientX - bounds.right);
        const distanceY = Math.max(bounds.top - clientY, 0, clientY - bounds.bottom);
        const distance = distanceX ** 2 + distanceY ** 2;
        return distance < nearest.distance ? { element, distance } : nearest;
      },
      { element: null, distance: Number.POSITIVE_INFINITY },
    ).element;
  };

  const updateDragPosition = (clientX, clientY) => {
    card.style.setProperty('--album-drag-x', `${clientX - dragOffset.pointerX}px`);
    card.style.setProperty('--album-drag-y', `${clientY - dragOffset.pointerY}px`);
  };

  const updateDropPosition = (clientX, clientY) => {
    const target = nearestAlbumCard(clientX, clientY);
    if (!target) return;
    const bounds = target.getBoundingClientRect();
    const galleryBounds = gallery.getBoundingClientRect();
    const hasMultipleColumns = galleryBounds.width > bounds.width * 1.5;
    const before = hasMultipleColumns
      ? clientX < bounds.left + bounds.width / 2
      : clientY < bounds.top + bounds.height / 2;
    const nextSortableSibling = (() => {
      let sibling = target.nextElementSibling;
      while (sibling === card) sibling = sibling.nextElementSibling;
      return sibling;
    })();
    if (before && target.previousElementSibling === placeholder) return;
    if (!before && nextSortableSibling === placeholder) return;
    movePlaceholder(before ? target : nextSortableSibling);
  };

  const beginDrag = () => {
    if (!card.isConnected || !handle.hasPointerCapture(pointerId)) return;
    const bounds = card.getBoundingClientRect();
    originalOrder = [...gallery.querySelectorAll(':scope > .album-card')].map(
      (element) => element.dataset.albumId,
    );
    placeholder = document.createElement('div');
    placeholder.className = 'album-card-placeholder';
    placeholder.style.height = `${bounds.height}px`;
    placeholder.setAttribute('aria-hidden', 'true');
    card.before(placeholder);
    dragging = true;
    dragOffset = {
      pointerX: pointerLatest.x,
      pointerY: pointerLatest.y,
    };
    card.classList.remove('reorder-pending');
    card.classList.add('dragging');
    gallery.classList.add('is-reordering');
    card.style.setProperty('--album-drag-left', `${bounds.left}px`);
    card.style.setProperty('--album-drag-top', `${bounds.top}px`);
    card.style.setProperty('--album-drag-width', `${bounds.width}px`);
    card.style.setProperty('--album-drag-height', `${bounds.height}px`);
  };

  const finish = (event) => {
    if (event?.pointerId !== undefined && event.pointerId !== pointerId) return;
    clearTimeout(holdTimer);
    card.classList.remove('reorder-pending');
    if (!dragging) {
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      return;
    }
    dragging = false;
    const floatingBounds = card.getBoundingClientRect();
    clearShiftStyles();
    placeholder.replaceWith(card);
    placeholder = null;
    card.classList.remove('dragging');
    gallery.classList.remove('is-reordering');
    card.style.removeProperty('--album-drag-left');
    card.style.removeProperty('--album-drag-top');
    card.style.removeProperty('--album-drag-width');
    card.style.removeProperty('--album-drag-height');
    card.style.removeProperty('--album-drag-x');
    card.style.removeProperty('--album-drag-y');
    const restingBounds = card.getBoundingClientRect();
    const settleX = floatingBounds.left - restingBounds.left;
    const settleY = floatingBounds.top - restingBounds.top;
    if (typeof card.animate === 'function') {
      const easing = getComputedStyle(document.documentElement)
        .getPropertyValue('--md-sys-motion-easing-emphasized-decelerate')
        .trim();
      card.animate(
        [
          { transform: `translate3d(${settleX}px, ${settleY}px, 0) scale(1.02)`, opacity: 0.94 },
          { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
        ],
        { duration: 280, easing },
      );
    }
    const nextOrder = [...gallery.querySelectorAll(':scope > .album-card')].map(
      (element) => element.dataset.albumId,
    );
    if (nextOrder.some((id, index) => id !== originalOrder[index])) {
      state.albumOrder = nextOrder;
      persistAlbumOrder();
      toast('相册顺序已保存');
    }
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  };

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    pointerId = event.pointerId;
    pointerStart = { x: event.clientX, y: event.clientY };
    pointerLatest = { ...pointerStart };
    card.classList.add('reorder-pending');
    handle.setPointerCapture(pointerId);
    holdTimer = setTimeout(() => {
      beginDrag();
    }, 320);
  });

  handle.addEventListener('pointermove', (event) => {
    if (event.pointerId !== pointerId) return;
    pointerLatest = { x: event.clientX, y: event.clientY };
    if (!dragging) {
      if (Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 12) {
        clearTimeout(holdTimer);
        card.classList.remove('reorder-pending');
      }
      return;
    }
    event.preventDefault();
    updateDragPosition(event.clientX, event.clientY);
    updateDropPosition(event.clientX, event.clientY);
  });

  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
  handle.addEventListener('lostpointercapture', finish);
  handle.addEventListener('contextmenu', (event) => event.preventDefault());
}

function renderAlbumsView() {
  const galleryElement = $('#albumsGallery');
  galleryElement.replaceChildren();
  $('#albumsEmpty').classList.toggle('hidden', state.albums.length > 0);
  galleryElement.classList.toggle('hidden', state.albums.length === 0);
  for (const album of orderedAlbums()) {
    const card = document.createElement('article');
    card.className = 'album-card';
    card.dataset.albumId = album.id;
    const cover = createAlbumCover(album);
    cover.classList.add('album-cover-interactive');
    cover.tabIndex = 0;
    cover.setAttribute('role', 'button');
    cover.setAttribute('aria-label', `查看「${album.name}」中的图片`);
    cover.addEventListener('click', () => {
      openAlbumImages(album).catch((error) => toast(error.message));
    });
    cover.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openAlbumImages(album).catch((error) => toast(error.message));
    });
    const body = document.createElement('div');
    body.className = 'album-card-body';
    const copy = document.createElement('div');
    copy.className = 'album-card-copy';
    const name = document.createElement('strong');
    name.textContent = album.name;
    const meta = document.createElement('span');
    meta.textContent = `${album.count} 张图片${album.description ? ` · ${album.description}` : ''}`;
    copy.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'album-card-actions';
    const coverButton = button('edit', `选择「${album.name}」的封面`, () => {
      openAlbumCoverDialog(album);
    });
    coverButton.disabled = albumImages(album.id).length === 0;
    const dragHandle = button('drag-indicator', `长按拖动「${album.name}」`, () => {});
    dragHandle.classList.add('album-drag-handle');
    bindAlbumReorder(card, dragHandle);
    actions.append(coverButton, dragHandle);
    body.append(copy, actions);
    card.append(cover, body);
    galleryElement.append(card);
  }
}

async function loadAlbumsView() {
  await loadOrganization();
  const entries = await Promise.all(
    state.albums.map(async (album) => {
      if (!album.count) return [album.id, []];
      try {
        const params = new URLSearchParams({
          albumId: album.id,
          page: '1',
          pageSize: '30',
          sort: 'newest',
        });
        const data = await api(`/images?${params}`);
        return [album.id, data.items];
      } catch {
        return [album.id, []];
      }
    }),
  );
  state.albumPreviews = new Map(entries);
  renderAlbumsView();
}

async function openAlbumImages(album) {
  state.filters.albumId = album.id;
  $('#albumFilter').value = album.id;
  await setView('active');
}

function openAlbumCoverDialog(album) {
  const images = albumImages(album.id);
  if (!images.length) {
    toast('相册中还没有可用作封面的图片');
    return;
  }
  state.coverAlbumId = album.id;
  $('#albumCoverSupporting').textContent =
    `为「${album.name}」选择封面。此偏好只保存在当前浏览器。`;
  const options = $('#albumCoverOptions');
  options.replaceChildren();
  for (const image of images) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'album-cover-option ripple-target';
    option.classList.toggle('selected', state.albumCovers[album.id] === image.id);
    option.setAttribute('aria-label', `使用 ${image.name} 作为封面`);
    const preview = document.createElement('img');
    preview.src = displayThumbnailUrl(image);
    preview.alt = image.name;
    option.append(preview);
    option.addEventListener('click', () => {
      state.albumCovers[album.id] = image.id;
      persistAlbumCovers();
      $('#albumCoverDialog').close();
      renderAlbumsView();
      toast('相册封面已更新');
    });
    bindRipple(option);
    options.append(option);
  }
  $('#albumCoverDialog').showModal();
}

async function refreshStatus() {
  state.status = await api('/status');
  $('#imageCount').textContent = String(state.status.stats.images);
  $('#storageSize').textContent = formatBytes(state.status.stats.bytes);
  $('#mcpEndpoint').textContent = state.status.mcpEndpoint;
  $('#authExample').textContent = `${state.header}: ${authValue()}`;
  $('#runtimeVersion').textContent = `ImgBed ${state.status.runtime.version}`;
  $('#runtimeUptime').textContent = formatDuration(state.status.runtime.uptimeSeconds);
  $('#runtimePixelLimit').textContent = `${Math.round(state.status.limits.maxPixels / 1_000_000)} MP`;
  if (state.status.runtime.lastBackupAt) {
    const lastBackup = new Date(state.status.runtime.lastBackupAt);
    const stale = Date.now() - lastBackup.getTime() > 7 * 24 * 60 * 60 * 1000;
    $('#runtimeLastBackup').textContent =
      `${lastBackup.toLocaleString('zh-CN')}${stale ? '（建议重新备份）' : ''}`;
  } else {
    $('#runtimeLastBackup').textContent = '从未（建议立即备份）';
  }
  $('#runtimeTokenStrength').textContent = state.status.runtime.tokenStrong
    ? '强'
    : '建议改用至少 24 位随机 Token';
}

async function boot() {
  await Promise.all([refreshStatus(), loadOrganization()]);
  await loadImages();
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');
}

function logout(showMessage = true) {
  state.token = '';
  sessionStorage.removeItem('imgbed_token');
  appView.classList.add('hidden');
  loginView.classList.remove('hidden');
  $('#tokenInput').value = '';
  if (showMessage) toast('已退出');
}

function beginUploadPanel(count, indeterminate = false, message) {
  clearTimeout(uploadPanelTimer);
  state.lastUploadedImages = [];
  $('#uploadingText').textContent = message || `正在上传 ${count} 张图片…`;
  $('#uploadingSupporting').textContent = indeterminate ? '服务器正在获取并处理图片' : '准备上传…';
  $('#uploadingIcon use').setAttribute('href', '/icons.svg#cloud-upload');
  $('#uploadResultActions').classList.add('hidden');
  $('#uploadProgress').classList.toggle('indeterminate', indeterminate);
  $('#uploadProgress').removeAttribute('aria-valuenow');
  $('#uploadProgressBar').style.width = indeterminate ? '' : '0%';
  const panel = $('#uploading');
  panel.classList.remove('hidden');
  requestAnimationFrame(() => panel.classList.add('show'));
}

function updateUploadProgress(percent) {
  const value = clamp(percent, 0, 100);
  $('#uploadProgress').classList.remove('indeterminate');
  $('#uploadProgress').setAttribute('aria-valuenow', String(Math.round(value)));
  $('#uploadProgressBar').style.width = `${value}%`;
  $('#uploadingSupporting').textContent =
    value < 100 ? `已上传 ${Math.round(value)}%` : '服务器正在保存图片…';
}

function completeUploadPanel(images) {
  state.lastUploadedImages = images;
  const duplicates = images.filter((image) => image.deduplicated).length;
  $('#uploadingText').textContent = `已完成 ${images.length} 张图片`;
  $('#uploadingSupporting').textContent =
    duplicates > 0 ? `${duplicates} 张内容相同，已自动去重` : '链接已经可以公开访问';
  $('#uploadingIcon use').setAttribute('href', '/icons.svg#check');
  $('#uploadProgress').classList.remove('indeterminate');
  $('#uploadProgress').setAttribute('aria-valuenow', '100');
  $('#uploadProgressBar').style.width = '100%';
  $('#uploadResultActions').classList.remove('hidden');
}

function hideUploadPanel() {
  const panel = $('#uploading');
  panel.classList.remove('show');
  clearTimeout(uploadPanelTimer);
  uploadPanelTimer = setTimeout(
    () => panel.classList.add('hidden'),
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 230,
  );
}

function uploadFormWithProgress(form, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/v1/images');
    request.setRequestHeader(state.header, authValue());
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress((event.loaded / event.total) * 100);
    });
    request.addEventListener('load', () => {
      let data;
      try {
        data = JSON.parse(request.responseText);
      } catch {
        data = null;
      }
      if (request.status >= 200 && request.status < 300) {
        resolve(data);
        return;
      }
      if (request.status === 401) logout(false);
      reject(new Error(data?.error?.message || `HTTP ${request.status}`));
    });
    request.addEventListener('error', () => reject(new Error('上传连接中断')));
    request.addEventListener('abort', () => reject(new Error('上传已取消')));
    request.send(form);
  });
}

async function uploadFiles(files) {
  if (!files.length) return;
  const imageFiles = [...files].filter((file) => file.type.startsWith('image/'));
  if (!imageFiles.length) {
    toast('剪贴板或文件中没有可上传的图片');
    return;
  }
  const form = new FormData();
  imageFiles.forEach((file) => form.append('files', file));
  beginUploadPanel(imageFiles.length);
  try {
    const data = await uploadFormWithProgress(form, updateUploadProgress);
    completeUploadPanel(data.images);
    state.page = 1;
    await Promise.all([loadImages(), refreshStatus()]);
  } catch (error) {
    toast(error.message);
    hideUploadPanel();
  }
}

async function toggleArchive(image) {
  if (
    !image.archived &&
    !confirm('归档后，公开链接将暂时显示“图片已归档”。原文件会继续保留，并可随时恢复。')
  ) {
    return;
  }
  try {
    await api(`/images/${image.id}`, {
      method: 'PATCH',
      body: { archived: !image.archived },
    });
    toast(image.archived ? '已取消归档' : '已归档');
    await loadImages();
  } catch (error) {
    toast(error.message);
  }
}

async function deleteOne(image) {
  if (
    !confirm(
      `永久删除「${image.name}」？原文件将从服务器移除，公开链接会显示“图片已删除”，此操作不可恢复。`,
    )
  ) {
    return;
  }
  try {
    await api(`/images/${image.id}`, { method: 'DELETE' });
    toast('已删除');
    await Promise.all([loadImages(), refreshStatus()]);
  } catch (error) {
    toast(error.message);
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  state.token = $('#tokenInput').value;
  $('#loginError').textContent = '';
  try {
    await boot();
    sessionStorage.setItem('imgbed_token', state.token);
  } catch (error) {
    $('#loginError').textContent = error.message;
  }
});

$('#themeButton').addEventListener('click', (event) => {
  event.stopPropagation();
  const menu = $('#themeMenu');
  setFloatingMenu(menu, $('#themeButton'), !menu.classList.contains('open'), true);
});
document.querySelectorAll('[data-theme-mode]').forEach((option) => {
  option.addEventListener('click', async () => {
    setFloatingMenu($('#themeMenu'), $('#themeButton'), false);
    $('#themeButton').focus();
    await selectThemeMode(option.dataset.themeMode);
  });
});
$('#pickFilesButton').addEventListener('click', () => $('#fileInput').click());
$('#emptyUploadButton').addEventListener('click', () => $('#fileInput').click());
$('#fabUploadButton').addEventListener('click', () => $('#fileInput').click());

$('#fileInput').addEventListener('change', (event) => {
  uploadFiles(event.target.files);
  event.target.value = '';
});
$('#finishUploadButton').addEventListener('click', hideUploadPanel);
$('#copyUploadedMarkdown').addEventListener('click', () => {
  const markdown = state.lastUploadedImages.map((image) => image.markdown).join('\n');
  copy(markdown, '已复制上传结果的 Markdown').catch((error) => toast(error.message));
});
$('#copyUploadedLinks').addEventListener('click', () => {
  const links = state.lastUploadedImages.map((image) => image.url).join('\n');
  copy(links, '已复制上传结果的链接').catch((error) => toast(error.message));
});
document.addEventListener('paste', (event) => {
  if (appView.classList.contains('hidden')) return;
  const images = [...(event.clipboardData?.items || [])]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (!images.length) return;
  event.preventDefault();
  toast(`已读取剪贴板中的 ${images.length} 张图片`);
  uploadFiles(images);
});

for (const eventName of ['dragenter', 'dragover']) {
  $('#dropZone').addEventListener(eventName, (event) => {
    event.preventDefault();
    $('#dropZone').classList.add('over');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  $('#dropZone').addEventListener(eventName, (event) => {
    event.preventDefault();
    $('#dropZone').classList.remove('over');
  });
}
$('#dropZone').addEventListener('drop', (event) => uploadFiles(event.dataTransfer.files));
$('#dropZone').addEventListener('click', () => $('#fileInput').click());
$('#dropZone').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    $('#fileInput').click();
  }
});

async function setView(view) {
  await runViewTransition(async () => {
    state.view = view;
    state.page = 1;
    const albumsActive = view === 'albums';
    $('#imagesView').classList.toggle('hidden', albumsActive);
    $('#albumsView').classList.toggle('hidden', !albumsActive);
    document.querySelectorAll('[data-view]').forEach((item) => {
      const active = item.dataset.view === view;
      item.classList.toggle('active', active);
      if (item.getAttribute('role') === 'tab') {
        item.setAttribute('aria-selected', String(active));
      }
    });
    if (albumsActive) {
      state.selected.clear();
      state.lastSelectedIndex = null;
      await loadAlbumsView();
    } else {
      const filteredAlbum = state.albums.find((album) => album.id === state.filters.albumId);
      $('.library-heading h2').textContent =
        view === 'archived' ? '归档图片' : filteredAlbum?.name || '图片作品流';
      await loadImages();
    }
  });
  (view === 'albums' ? $('#albumsView') : $('.library-heading')).scrollIntoView({
    behavior: 'smooth',
    block: 'start',
  });
}

document.querySelectorAll('[data-view]').forEach((item) => {
  item.addEventListener('click', () => {
    if (item.dataset.view === 'active' || item.dataset.view === 'archived') {
      state.filters.albumId = '';
      $('#albumFilter').value = '';
    }
    setView(item.dataset.view).catch((error) => toast(error.message));
  });
});

$('#searchInput').addEventListener('input', () => {
  clearTimeout(searchTimer);
  renderSearchSyntaxMenu();
  if (incompleteSearchSyntax()) return;
  searchTimer = setTimeout(() => {
    state.page = 1;
    if (state.view === 'albums') {
      state.filters.albumId = '';
      $('#albumFilter').value = '';
      setView('active').catch((error) => toast(error.message));
    } else {
      loadImages().catch((error) => toast(error.message));
    }
  }, 250);
});
$('#searchInput').addEventListener('focus', renderSearchSyntaxMenu);
$('#searchInput').addEventListener('blur', () => {
  setTimeout(() => {
    if (!$('#searchSyntaxMenu').contains(document.activeElement)) closeSearchSyntaxMenu();
  }, 100);
});
$('#searchInput').addEventListener('keydown', (event) => {
  const menu = $('#searchSyntaxMenu');
  if (menu.hidden) return;
  const options = [...menu.querySelectorAll('.search-syntax-option')];
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setSearchSyntaxSelection(searchSuggestionIndex + 1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    setSearchSyntaxSelection(searchSuggestionIndex - 1);
  } else if (event.key === 'Enter' && options[searchSuggestionIndex]) {
    event.preventDefault();
    applySearchSyntax(options[searchSuggestionIndex].querySelector('code').textContent);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeSearchSyntaxMenu();
  }
});

$('#sortButton').addEventListener('click', (event) => {
  event.stopPropagation();
  const menu = $('#sortMenu');
  setFloatingMenu(menu, $('#sortButton'), !menu.classList.contains('open'), true);
});
document.querySelectorAll('[data-sort-value]').forEach((option) => {
  option.addEventListener('click', () => {
    $('#sortSelect').value = option.dataset.sortValue;
    syncSortControl();
    setFloatingMenu($('#sortMenu'), $('#sortButton'), false);
    $('#sortButton').focus();
    $('#sortSelect').dispatchEvent(new Event('change', { bubbles: true }));
  });
});

$('#previousPage').addEventListener('click', async () => {
  state.page -= 1;
  await loadImages();
});
$('#nextPage').addEventListener('click', async () => {
  state.page += 1;
  await loadImages();
});
$('#clearSelectionButton').addEventListener('click', () => {
  state.selected.clear();
  state.lastSelectedIndex = null;
  render();
});
function selectedImages() {
  return state.items.filter((image) => state.selected.has(image.id));
}

function renderBatchAlbumChoices(images) {
  const choices = $('#batchAlbumChoices');
  choices.replaceChildren();
  const hasAlbums = state.albums.length > 0;
  choices.classList.toggle('hidden', !hasAlbums);
  $('#batchAlbumsEmpty').classList.toggle('hidden', hasAlbums);
  $('#saveBatchAlbumsButton').disabled = !hasAlbums;
  for (const album of state.albums) {
    const membershipCount = images.filter((image) =>
      image.albums.some((imageAlbum) => imageAlbum.id === album.id),
    ).length;
    const label = document.createElement('label');
    label.className = 'batch-album-choice';
    label.classList.toggle('partial', membershipCount > 0 && membershipCount < images.length);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = album.id;
    input.checked = membershipCount === images.length;
    input.indeterminate = membershipCount > 0 && membershipCount < images.length;
    input.dataset.dirty = 'false';
    const copy = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = album.name;
    const status = document.createElement('small');
    status.textContent =
      membershipCount === images.length
        ? '全部已加入'
        : membershipCount
          ? `${membershipCount} / ${images.length} 张已加入`
          : '均未加入';
    input.addEventListener('change', () => {
      input.indeterminate = false;
      input.dataset.dirty = 'true';
      label.classList.remove('partial');
      status.textContent = input.checked ? '将全部加入' : '将全部移出';
      $('#batchAlbumsResult').classList.add('hidden');
    });
    copy.append(name, status);
    label.append(input, copy);
    choices.append(label);
  }
}

async function openBatchAlbumsDialog() {
  const images = selectedImages();
  if (!images.length) return;
  await loadOrganization();
  $('#batchAlbumsSupporting').textContent =
    `为已选择的 ${images.length} 张图片设置相册。显示“部分已加入”的相册在修改前会保持原状。`;
  $('#batchAlbumsResult').classList.add('hidden');
  $('#batchAlbumsResult').classList.remove('success');
  renderBatchAlbumChoices(images);
  $('#batchAlbumsDialog').showModal();
}

$('#batchAlbumsButton').addEventListener('click', () => {
  openBatchAlbumsDialog().catch((error) => toast(error.message));
});

$('#batchAlbumsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const changes = [...document.querySelectorAll('#batchAlbumChoices input[data-dirty="true"]')];
  if (!changes.length) {
    $('#batchAlbumsResult').textContent = '请至少修改一个相册选项。';
    $('#batchAlbumsResult').classList.remove('success');
    $('#batchAlbumsResult').classList.remove('hidden');
    return;
  }
  const images = selectedImages();
  const buttonElement = $('#saveBatchAlbumsButton');
  buttonElement.disabled = true;
  try {
    await Promise.all(
      images.map((image) => {
        const albumIds = new Set(image.albums.map((album) => album.id));
        for (const change of changes) {
          if (change.checked) albumIds.add(change.value);
          else albumIds.delete(change.value);
        }
        return api(`/images/${image.id}/organization`, {
          method: 'PUT',
          body: {
            tags: image.tags.map((tag) => tag.name),
            albumIds: [...albumIds],
          },
        });
      }),
    );
    $('#batchAlbumsDialog').close();
    await Promise.all([loadImages(), loadOrganization()]);
    toast(`已更新 ${images.length} 张图片的相册`);
  } catch (error) {
    $('#batchAlbumsResult').textContent = error.message;
    $('#batchAlbumsResult').classList.remove('success');
    $('#batchAlbumsResult').classList.remove('hidden');
  } finally {
    buttonElement.disabled = false;
  }
});

$('#copySelectedLinksButton').addEventListener('click', () => {
  copy(
    selectedImages().map((image) => image.url).join('\n'),
    `已复制 ${state.selected.size} 个公开链接`,
  ).catch((error) => toast(error.message));
});
$('#copySelectedMarkdownButton').addEventListener('click', () => {
  copy(
    selectedImages().map((image) => image.markdown).join('\n'),
    `已复制 ${state.selected.size} 条 Markdown`,
  ).catch((error) => toast(error.message));
});
$('#archiveSelectedButton').addEventListener('click', async () => {
  const archived = state.view !== 'archived';
  if (
    archived &&
    !confirm(`归档选中的 ${state.selected.size} 张图片？归档期间公开链接会显示状态占位图。`)
  ) {
    return;
  }
  try {
    await api('/images/batch-update', {
      method: 'POST',
      body: { ids: [...state.selected], archived },
    });
    toast(archived ? '已批量归档' : '已批量取消归档');
    await loadImages();
  } catch (error) {
    toast(error.message);
  }
});
$('#deleteSelectedButton').addEventListener('click', async () => {
  if (
    !confirm(
      `永久删除选中的 ${state.selected.size} 张图片？原文件将从服务器移除，公开链接会显示“图片已删除”，此操作不可恢复。`,
    )
  ) {
    return;
  }
  try {
    await api('/images/batch-delete', {
      method: 'POST',
      body: { ids: [...state.selected] },
    });
    toast('已批量删除');
    await Promise.all([loadImages(), refreshStatus()]);
  } catch (error) {
    toast(error.message);
  }
});

function syncFiltersFromControls() {
  state.filters.type = $('#typeFilter').value;
  state.filters.dateFrom = $('#dateFromFilter').value;
  state.filters.dateTo = $('#dateToFilter').value;
  state.filters.minSize = $('#sizeFilter').value;
  state.filters.albumId = $('#albumFilter').value;
  state.filters.tag = $('#tagFilter').value;
  state.filters.sort = $('#sortSelect').value;
}

function applyFilters() {
  syncFiltersFromControls();
  document.querySelector('[data-quick-filter="untagged"]').classList.toggle(
    'selected',
    state.filters.untagged,
  );
  state.page = 1;
  loadImages().catch((error) => toast(error.message));
}

$('#filterButton').addEventListener('click', () => {
  const hidden = $('#filterPanel').classList.toggle('hidden');
  $('#filterButton').setAttribute('aria-expanded', String(!hidden));
});
for (const selector of [
  '#typeFilter',
  '#dateFromFilter',
  '#dateToFilter',
  '#sizeFilter',
  '#albumFilter',
  '#tagFilter',
  '#sortSelect',
]) {
  $(selector).addEventListener('change', applyFilters);
}
$('#sortSelect').addEventListener('change', syncSortControl);
document.querySelectorAll('[data-quick-filter]').forEach((button) => {
  button.addEventListener('click', () => {
    const filter = button.dataset.quickFilter;
    if (filter === 'recent') {
      const date = new Date();
      date.setDate(date.getDate() - 30);
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      $('#dateFromFilter').value = `${year}-${month}-${day}`;
      state.filters.untagged = false;
    } else if (filter === 'large') {
      $('#sizeFilter').value = '5242880';
      state.filters.untagged = false;
    } else if (filter === 'untagged') {
      state.filters.untagged = !state.filters.untagged;
      button.classList.toggle('selected', state.filters.untagged);
    }
    applyFilters();
  });
});
$('#clearFiltersButton').addEventListener('click', () => {
  for (const selector of [
    '#typeFilter',
    '#dateFromFilter',
    '#dateToFilter',
    '#sizeFilter',
    '#albumFilter',
    '#tagFilter',
  ]) {
    $(selector).value = '';
  }
  $('#sortSelect').value = 'newest';
  syncSortControl();
  state.filters.untagged = false;
  document.querySelectorAll('[data-quick-filter]').forEach((button) => {
    button.classList.remove('selected');
  });
  applyFilters();
});

$('#urlUploadButton').addEventListener('click', () => $('#urlDialog').showModal());
$('#urlUploadForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#urlDialog').close();
  beginUploadPanel(1, true, '正在从 URL 保存图片…');
  try {
    const data = await api('/images/from-url', {
      method: 'POST',
      body: { url: $('#urlInput').value, name: $('#urlNameInput').value || undefined },
    });
    $('#urlUploadForm').reset();
    completeUploadPanel([data.image]);
    await Promise.all([loadImages(), refreshStatus()]);
  } catch (error) {
    toast(error.message);
    hideUploadPanel();
  }
});

$('#detailsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const image = state.detailsImage;
  const name = $('#detailsNameInput').value.trim();
  if (!image || !name) return;
  try {
    const tags = $('#detailsTagsInput').value
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
    const albumIds = [...document.querySelectorAll('#detailsAlbumChoices input:checked')].map(
      (input) => input.value,
    );
    const [, organization] = await Promise.all([
      api(`/images/${image.id}`, { method: 'PATCH', body: { name } }),
      api(`/images/${image.id}/organization`, {
        method: 'PUT',
        body: { tags, albumIds },
      }),
    ]);
    state.detailsImage = organization.image;
    $('#detailsDialog').close();
    toast('图片详情已更新');
    await Promise.all([loadImages(), loadOrganization()]);
  } catch (error) {
    toast(error.message);
  }
});

function openShareDialog(target) {
  $('#shareForm').reset();
  setFloatingMenu($('#shareExpiryMenu'), $('#shareExpiryButton'), false);
  syncShareExpiryFields();
  $('#shareResultField').classList.add('hidden');
  $('#shareImageId').value = target.imageId || '';
  $('#shareAlbumId').value = target.albumId || '';
  $('#shareTargetName').textContent = `分享「${target.name}」；未创建分享前，相册和图片不会额外公开。`;
  $('#shareDialog').showModal();
}

function syncShareExpiryFields() {
  const expiry = $('#shareExpirySelect');
  const selected = expiry.options[expiry.selectedIndex];
  $('#shareExpiryLabel').textContent = selected?.textContent || '长期有效';
  document.querySelectorAll('[data-share-expiry-value]').forEach((option) => {
    option.setAttribute('aria-checked', String(option.dataset.shareExpiryValue === expiry.value));
  });
  const custom = $('#shareExpirySelect').value === 'custom';
  $('#shareCustomExpiry').classList.toggle('hidden', !custom);
  $('#shareCustomExpiryInput').required = custom;
  const days = $('#shareCustomExpiryUnit').value === '24';
  $('#shareCustomExpiryInput').max = days ? '365' : '8760';
  document.querySelectorAll('[data-share-expiry-unit]').forEach((option) => {
    const selectedUnit = option.dataset.shareExpiryUnit === $('#shareCustomExpiryUnit').value;
    option.classList.toggle('selected', selectedUnit);
    option.setAttribute('aria-pressed', String(selectedUnit));
  });
}

$('#shareExpiryButton').addEventListener('click', (event) => {
  event.stopPropagation();
  const menu = $('#shareExpiryMenu');
  setFloatingMenu(menu, $('#shareExpiryButton'), !menu.classList.contains('open'), true);
});
document.querySelectorAll('[data-share-expiry-value]').forEach((option) => {
  option.addEventListener('click', () => {
    $('#shareExpirySelect').value = option.dataset.shareExpiryValue;
    syncShareExpiryFields();
    setFloatingMenu($('#shareExpiryMenu'), $('#shareExpiryButton'), false);
    $('#shareExpiryButton').focus();
    if ($('#shareExpirySelect').value === 'custom') $('#shareCustomExpiryInput').focus();
  });
});
document.querySelectorAll('[data-share-expiry-unit]').forEach((option) => {
  option.addEventListener('click', () => {
    $('#shareCustomExpiryUnit').value = option.dataset.shareExpiryUnit;
    syncShareExpiryFields();
  });
});

$('#openImageShareButton').addEventListener('click', () => {
  if (!state.detailsImage) return;
  $('#detailsDialog').close();
  openShareDialog({ imageId: state.detailsImage.id, name: state.detailsImage.name });
});

$('#shareForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const expiryChoice = $('#shareExpirySelect').value;
    let expires = expiryChoice ? Number(expiryChoice) : undefined;
    if (expiryChoice === 'custom') {
      const amount = Number($('#shareCustomExpiryInput').value);
      const unitHours = Number($('#shareCustomExpiryUnit').value);
      expires = amount * unitHours;
      if (!Number.isFinite(expires) || expires <= 0 || expires > 24 * 365) {
        throw new Error('自定义有效期需要在 1 小时到 1 年之间');
      }
    }
    const data = await api('/shares', {
      method: 'POST',
      body: {
        ...($('#shareImageId').value ? { imageId: $('#shareImageId').value } : {}),
        ...($('#shareAlbumId').value ? { albumId: $('#shareAlbumId').value } : {}),
        ...($('#sharePasswordInput').value
          ? { password: $('#sharePasswordInput').value }
          : {}),
        ...(expires ? { expiresInHours: expires } : {}),
      },
    });
    $('#shareResultUrl').textContent = data.share.url;
    $('#shareResultField').classList.remove('hidden');
    toast('私密分享链接已生成');
    await loadManagementData();
  } catch (error) {
    toast(error.message);
  }
});

const storageDriverLabels = {
  local: '本地磁盘',
  s3: 'AWS S3',
  r2: 'Cloudflare R2',
  oss: '阿里云 OSS',
  cos: '腾讯云 COS',
  kodo: '七牛云 Kodo',
  uss: '又拍云 USS',
  sftp: 'SFTP',
  ftp: 'FTP',
  webdav: 'WebDAV',
  minio: 'MinIO',
};

const STORAGE_DRIVER_LOGOS = Object.freeze({
  s3: 'data:image/svg+xml;base64,PHN2ZyBmaWxsPSJjdXJyZW50Q29sb3IiIGZpbGwtcnVsZT0iZXZlbm9kZCIgaGVpZ2h0PSIxZW0iIHN0eWxlPSJmbGV4Om5vbmU7bGluZS1oZWlnaHQ6MSIgdmlld0JveD0iMCAwIDI0IDI0IiB3aWR0aD0iMWVtIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjx0aXRsZT5BV1M8L3RpdGxlPjxwYXRoIGQ9Ik02Ljc2MyAxMS4yMTJjMCAuMjk2LjAzMi41MzUuMDg4LjcxLjA2NC4xNzYuMTQ0LjM2OC4yNTYuNTc2LjA0LjA2My4wNTYuMTI3LjA1Ni4xODMgMCAuMDgtLjA0OC4xNi0uMTUyLjI0bC0uNTAzLjMzNWEuMzgzLjM4MyAwIDAxLS4yMDguMDcyYy0uMDggMC0uMTYtLjA0LS4yMzktLjExMmEyLjQ3IDIuNDcgMCAwMS0uMjg3LS4zNzUgNi4xOCA2LjE4IDAgMDEtLjI0OC0uNDcxYy0uNjIyLjczNC0xLjQwNSAxLjEwMS0yLjM0NyAxLjEwMS0uNjcgMC0xLjIwNS0uMTkxLTEuNTk2LS41NzQtLjM5LS4zODQtLjU5LS44OTQtLjU5LTEuNTMzIDAtLjY3OC4yNC0xLjIzLjcyNi0xLjY0NC40ODctLjQxNSAxLjEzMy0uNjIzIDEuOTU1LS42MjMuMjcyIDAgLjU1MS4wMjQuODQ2LjA2NC4yOTYuMDQuNi4xMDQuOTE4LjE3NnYtLjU4M2MwLS42MDctLjEyNy0xLjAzLS4zNzUtMS4yNzctLjI1NS0uMjQ4LS42ODYtLjM2Ny0xLjMtLjM2Ny0uMjggMC0uNTY4LjAzMS0uODYzLjEwMy0uMjk1LjA3Mi0uNTgzLjE2LS44NjIuMjcyYTIuNCAyLjQgMCAwMS0uMjguMTA0LjQ4OC40ODggMCAwMS0uMTI3LjAyM2MtLjExMiAwLS4xNjgtLjA4LS4xNjgtLjI0N3YtLjM5MWMwLS4xMjguMDE2LS4yMjQuMDU2LS4yOGEuNTk3LjU5NyAwIDAxLjIyNC0uMTY3IDQuNTc3IDQuNTc3IDAgMDExLjAwNS0uMzYgNC44NCA0Ljg0IDAgMDExLjI0Ni0uMTUxYy45NSAwIDEuNjQ0LjIxNiAyLjA5MS42NDcuNDQuNDMuNjYyIDEuMDg1LjY2MiAxLjk2M3YyLjU4NmguMDE2em0tMy4yNCAxLjIxNGMuMjYzIDAgLjUzNC0uMDQ4LjgyMi0uMTQ0YTEuNzggMS43OCAwIDAwLjc1OC0uNTEgMS4yNyAxLjI3IDAgMDAuMjcyLS41MTJjLjA0Ny0uMTkxLjA4LS40MjMuMDgtLjY5NHYtLjMzNWE2LjY2IDYuNjYgMCAwMC0uNzM1LS4xMzYgNi4wMiA2LjAyIDAgMDAtLjc1LS4wNDhjLS41MzUgMC0uOTI2LjEwNC0xLjE5LjMyLS4yNjMuMjE1LS4zOS41MTgtLjM5LjkxNyAwIC4zNzUuMDk1LjY1NS4yOTUuODQ2LjE5MS4yLjQ3LjI5Ni44MzguMjk2em02LjQxLjg2MmMtLjE0NCAwLS4yNC0uMDI0LS4zMDQtLjA4LS4wNjQtLjA0OC0uMTItLjE2LS4xNjgtLjMxMUw3LjU4NiA2LjcyNmExLjM5OCAxLjM5OCAwIDAxLS4wNzItLjMyYzAtLjEyOC4wNjQtLjIuMTkxLS4yaC43ODNjLjE1MSAwIC4yNTUuMDI1LjMxLjA4LjA2NS4wNDguMTEzLjE2LjE2LjMxMmwxLjM0MiA1LjI4NCAxLjI0NS01LjI4NGMuMDQtLjE2LjA4OC0uMjY0LjE1MS0uMzEyYS41NDkuNTQ5IDAgMDEuMzItLjA4aC42MzhjLjE1MiAwIC4yNTYuMDI1LjMyLjA4LjA2My4wNDguMTIuMTYuMTUxLjMxMmwxLjI2MSA1LjM0OCAxLjM4MS01LjM0OGMuMDQ4LS4xNi4xMDQtLjI2NC4xNi0uMzEyYS41Mi41MiAwIDAxLjMxMS0uMDhoLjc0M2MuMTI3IDAgLjIuMDY1LjIuMiAwIC4wNC0uMDA5LjA4LS4wMTcuMTI4YTEuMTM3IDEuMTM3IDAgMDEtLjA1Ni4ybC0xLjkyMyA2LjE3Yy0uMDQ4LjE2LS4xMDQuMjYzLS4xNjguMzExYS41MS41MSAwIDAxLS4zMDMuMDhoLS42ODdjLS4xNSAwLS4yNTUtLjAyNC0uMzItLjA4LS4wNjMtLjA1Ni0uMTE5LS4xNi0uMTUtLjMyTDEyLjMyIDcuNzQ3bC0xLjIzIDUuMTRjLS4wNC4xNi0uMDg3LjI2NC0uMTUuMzItLjA2NS4wNTYtLjE3Ny4wOC0uMzIuMDhsLS42ODYuMDAxem0xMC4yNTYuMjE1Yy0uNDE1IDAtLjgzLS4wNDgtMS4yMjktLjE0My0uMzk5LS4wOTYtLjcxLS4yLS45MTgtLjMyLS4xMjgtLjA3MS0uMjE1LS4xNTEtLjI0Ny0uMjIzYS41NjMuNTYzIDAgMDEtLjA0OC0uMjI0di0uNDA3YzAtLjE2Ny4wNjQtLjI0Ny4xODMtLjI0Ny4wNDggMCAuMDk2LjAwOC4xNDQuMDI0LjA0OC4wMTYuMTIuMDQ4LjIuMDguMjcxLjEyLjU2Ni4yMTUuODc4LjI3OS4zMi4wNjQuNjMuMDk2Ljk1LjA5Ni41MDIgMCAuODk0LS4wODggMS4xNjUtLjI2NGEuODYuODYgMCAwMC40MTUtLjc1OC43NzcuNzc3IDAgMDAtLjIxNS0uNTU5Yy0uMTQ0LS4xNTEtLjQxNi0uMjg3LS44MDctLjQxNWwtMS4xNTctLjM2Yy0uNTgzLS4xODMtMS4wMTQtLjQ1NC0xLjI3Ny0uODEzYTEuOTAyIDEuOTAyIDAgMDEtLjQtMS4xNThjMC0uMzM1LjA3My0uNjMuMjE2LS44ODYuMTQ0LS4yNTUuMzM1LS40NzkuNTc1LS42NTQuMjQtLjE4NC41MS0uMzIuODMtLjQxNS4zMi0uMDk2LjY1NS0uMTM2IDEuMDA2LS4xMzYuMTc1IDAgLjM2LjAwOC41MzUuMDMyLjE4My4wMjQuMzUuMDU2LjUxOC4wODguMTYuMDQuMzEyLjA4LjQ1NS4xMjcuMTQ0LjA0OC4yNTYuMDk2LjMzNi4xNDRhLjY5LjY5IDAgMDEuMjQuMi40My40MyAwIDAxLjA3MS4yNjN2LjM3NWMwIC4xNjgtLjA2NC4yNTYtLjE4NC4yNTZhLjgzLjgzIDAgMDEtLjMwMy0uMDk2IDMuNjUyIDMuNjUyIDAgMDAtMS41MzItLjMxMWMtLjQ1NSAwLS44MTUuMDcxLTEuMDYyLjIyMy0uMjQ4LjE1Mi0uMzc1LjM4My0uMzc1LjcxIDAgLjIyNC4wOC40MTYuMjQuNTY3LjE2LjE1Mi40NTQuMzA0Ljg3Ny40NGwxLjEzNC4zNThjLjU3NC4xODQuOTkuNDQgMS4yMzcuNzY3LjI0Ny4zMjcuMzY3LjcwMi4zNjcgMS4xMTcgMCAuMzQzLS4wNzIuNjU1LS4yMDcuOTI2YTIuMTU3IDIuMTU3IDAgMDEtLjU4My43MDNjLS4yNDguMi0uNTQzLjM0My0uODg2LjQ0Ny0uMzYuMTExLS43MzQuMTY3LTEuMTQyLjE2N3oiPjwvcGF0aD48cGF0aCBkPSJNLjM3OCAxNS40NzVjMy4zODQgMS45NjMgNy41NiAzLjE1MyAxMS44NzcgMy4xNTMgMi45MTQgMCA2LjExNC0uNjA3IDkuMDYtMS44NTIuNDQtLjIuODE0LjI4Ny4zODMuNjA3LTIuNjI2IDEuOTQtNi40NDIgMi45NjktOS43MjIgMi45NjktNC41OTggMC04Ljc0LTEuNy0xMS44Ny00LjUyNi0uMjQ3LS4yMjMtLjAyNC0uNTI3LjI3Mi0uMzUxem0yMy41MzEtLjJjLjI4Ny4zNi0uMDggMi44MjYtMS40ODUgNC4wMDctLjIxNS4xODQtLjQyMy4wODgtLjMyNy0uMTUxbC4xNzUtLjQzOWMuMzQzLS44OC44MDItMi4xOTguNTItMi41NTUtLjMzNi0uNDMtMi4yMi0uMjA3LTMuMDc0LS4xMDMtLjI1NS4wMzItLjI5NS0uMTkyLS4wNjMtLjM2IDEuNS0xLjA1MyAzLjk2Ny0uNzUgNC4yNTQtLjM5OXoiIGZpbGw9IiNGOTAiPjwvcGF0aD48L3N2Zz4=',
  r2: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjFlbSIgc3R5bGU9ImZsZXg6bm9uZTtsaW5lLWhlaWdodDoxIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIxZW0iIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPkNsb3VkZmxhcmU8L3RpdGxlPjxwYXRoIGQ9Ik0xNi40OTMgMTcuNGMuMTM1LS41Mi4wOC0uOTgzLS4xNjEtMS4zMzgtLjIxNS0uMzI4LS41OTItLjUxOS0xLjA1LS41MTlsLTguNjYzLS4xMDlhLjE0OC4xNDggMCAwMS0uMTM1LS4wODJjLS4wMjctLjA1NC0uMDI3LS4xMDktLjAyNy0uMTYzLjAyNy0uMDgyLjEwOC0uMTY0LjE4OS0uMTY0bDguNzQ0LS4xMWMxLjA1LS4wNTQgMi4xNTMtLjkgMi41NTYtMS45MzdsLjUxMS0xLjMxYy4wMjctLjA1NS4wMjctLjExLjAyNy0uMTY0QzE3LjkyIDguOTEgMTUuNjYgNyAxMi45NDIgN2MtMi41MDMgMC00LjYyOCAxLjYzOC01LjM4MSAzLjkwM2EyLjQzMiAyLjQzMiAwIDAwLTEuODAzLS40OTFjLTEuMjEuMTA5LTIuMTUzIDEuMDkyLTIuMjg3IDIuMzItLjAyNy4zMjggMCAuNjI4LjA1NC45QzEuNTYgMTMuNjg4IDAgMTUuMzI2IDAgMTcuMzE5YzAgLjE5LjAyNy4zNTUuMDI3LjU0NSAwIC4wODIuMDguMTM3LjE2MS4xMzdoMTUuOTgzYy4wOCAwIC4xODgtLjA1NS4yMTUtLjE2NGwuMTA3LS40MzciIGZpbGw9IiNGMzgwMjAiPjwvcGF0aD48cGF0aCBkPSJNMTkuMjM4IDExLjc1aC0uMjQyYy0uMDU0IDAtLjEwOC4wNTQtLjEzNS4xMDlsLS4zNSAxLjJjLS4xMzQuNTItLjA4Ljk4My4xNjIgMS4zMzguMjE1LjMyOC41OTIuNTE4IDEuMDUuNTE4bDEuODU1LjExYy4wNTQgMCAuMTA4LjAyNy4xMzUuMDgyLjAyNy4wNTQuMDI3LjEwOS4wMjcuMTYzLS4wMjcuMDgyLS4xMDguMTY0LS4xODguMTY0bC0xLjkxLjExYy0xLjA1LjA1NC0yLjE1My45LTIuNTU3IDEuOTM3bC0uMTM0LjM1NWMtLjAyNy4wNTUuMDI2LjEzNy4xMDcuMTM3aDYuNTkyYy4wODEgMCAuMTYyLS4wNTUuMTYyLS4xMzcuMTA3LS40MS4xODgtLjg0Ni4xODgtMS4zMS0uMDI3LTIuNjItMi4xNTMtNC43NzctNC43NjItNC43NzciIGZpbGw9IiNGQ0FEMzIiPjwvcGF0aD48L3N2Zz4=',
  oss: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjFlbSIgc3R5bGU9ImZsZXg6bm9uZTtsaW5lLWhlaWdodDoxIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIxZW0iIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPkFsaWJhYmFDbG91ZDwvdGl0bGU+PHBhdGggZD0iTTE0Ljc1MiA0LjY0aDUuMjc0QzIyLjI0MiA0LjY0IDI0IDYuNDc1IDI0IDguNjkxVjE1LjhhMy45NDcgMy45NDcgMCAwMS0zLjk3NCAzLjk3NWgtNS4yNzRsMS4yOTktMS44MzUgMy44MjItMS4yMjJjLjY4OC0uMjMgMS4xNDYtLjkxOCAxLjE0Ni0xLjYwNXYtNS44MWMwLS42ODctLjQ1OC0xLjM3NS0xLjE0Ni0xLjYwNUwxNi4wNSA2LjQ3NWwtMS4zLTEuODM1ek0yLjk4IDE1LjExMWMwIC42ODguNDYgMS4zNzYgMS4xNDcgMS42MDZsMy44MjIgMS4xNDYgMS4zIDEuODM1SDMuOTc0QTMuOTQ3IDMuOTQ3IDAgMDEwIDE1LjcyM1Y4LjY5YzAtMi4yMTYgMS43NTgtNC4wNSAzLjk3NS00LjA1aDUuMjczTDcuOTUgNi40NzQgNC4xMjcgNy42OTdjLS42ODguMjMtMS4xNDYuOTE4LTEuMTQ2IDEuNjA2djUuODA4eiIgZmlsbD0iI0ZGNkEwMCI+PC9wYXRoPjxwYXRoIGQ9Ik0xNi4wNTEgMTEuMjEzSDguMDI1djEuODM1aDguMDI2di0xLjgzNXoiIGZpbGw9IiNGRjZBMDAiPjwvcGF0aD48L3N2Zz4=',
  cos: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjFlbSIgc3R5bGU9ImZsZXg6bm9uZTtsaW5lLWhlaWdodDoxIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIxZW0iIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPlRlbmNlbnRDbG91ZDwvdGl0bGU+PHBhdGggZD0iTTIwLjA0ODMgMTcuMTQxNkMxOS42OTQ1IDE3LjQ5MTQgMTguOTg3IDE4LjAxNjEgMTcuNzQ4OCAxOC4wMTYxQzE3LjIxODIgMTguMDE2MSAxNi41OTkxIDE4LjAxNjEgMTYuMzMzOCAxOC4wMTYxQzE1Ljk4IDE4LjAxNjEgMTMuMzI2OCAxOC4wMTYxIDEwLjE0MyAxOC4wMTYxQzEyLjQ0MjQgMTUuODI5OCAxNC4zODgxIDEzLjk5MzIgMTQuNTY1IDEzLjgxODNDMTQuNzQxOSAxMy42NDM0IDE1LjE4NDEgMTMuMjA2MSAxNS42MjYzIDEyLjg1NjNDMTYuNTEwNyAxMi4wNjkyIDE3LjIxODIgMTEuOTgxNyAxNy44MzczIDExLjk4MTdDMTguNzIxNyAxMS45ODE3IDE5LjQyOTIgMTIuMzMxNiAyMC4wNDgzIDEyLjg1NjNDMjEuMjg2NCAxMy45OTMyIDIxLjI4NjQgMTYuMDA0NyAyMC4wNDgzIDE3LjE0MTZaTTIxLjU1MTggMTEuNDU3QzIwLjY2NzQgMTAuNDk1IDE5LjM0MDggOS44ODI4MSAxNy45MjU3IDkuODgyODFDMTYuNjg3NSA5Ljg4MjgxIDE1LjYyNjMgMTAuMzIwMSAxNC42NTM0IDExLjAxOTdDMTQuMjk5NyAxMS4zNjk1IDEzLjc2OSAxMS43MTk0IDEzLjMyNjggMTIuMjQ0MUMxMi45NzMxIDEyLjU5MzkgNS4zNjcxOSAxOS45NDAxIDUuMzY3MTkgMTkuOTQwMUM1LjgwOTM5IDIwLjAyNzYgNi4zNDAwMyAyMC4wMjc2IDYuNzgyMjMgMjAuMDI3NkM3LjIyNDQzIDIwLjAyNzYgMTYuMDY4NSAyMC4wMjc2IDE2LjQyMjIgMjAuMDI3NkMxNy4xMjk4IDIwLjAyNzYgMTcuNjYwNCAyMC4wMjc2IDE4LjE5MSAxOS45NDAxQzE5LjM0MDggMTkuODUyNyAyMC40OTA1IDE5LjQxNTQgMjEuNDYzMyAxOC41NDA5QzIzLjQ5NzUgMTYuNjE2OCAyMy40OTc1IDEzLjM4MSAyMS41NTE4IDExLjQ1N1oiIGZpbGw9IiMwMEEzRkYiPjwvcGF0aD48cGF0aCBkPSJNOS4xNzAxIDEwLjkzMjNDOC4xOTcyNiAxMC4yMzI2IDcuMjI0NDIgOS44ODI4MSA2LjA3NDY5IDkuODgyODFDNC42NTk2NSA5Ljg4MjgxIDMuMzMzMDQgMTAuNDk1IDIuNDQ4NjQgMTEuNDU3QzAuNTAyOTUyIDEzLjQ2ODUgMC41MDI5NTIgMTYuNjE2OCAyLjUzNzA4IDE4LjYyODNDMy40MjE0OCAxOS40MTU0IDQuMzA1ODkgMTkuODUyNyA1LjM2NzE3IDE5Ljk0MDFMNy40MDEzIDE4LjAxNjFDNy4wNDc1NCAxOC4wMTYxIDYuNjA1MzMgMTguMDE2MSA2LjI1MTU3IDE4LjAxNjFDNS4xMDE4NSAxNy45Mjg3IDQuMzk0MzMgMTcuNTc4OSAzLjk1MjEyIDE3LjE0MTZDMi43MTM5NiAxNS45MTcyIDIuNzEzOTYgMTMuOTkzMiAzLjg2MzY4IDEyLjc2ODhDNC40ODI3NyAxMi4xNTY2IDUuMTkwMjkgMTEuODk0MyA2LjA3NDY5IDExLjg5NDNDNi42MDUzMyAxMS44OTQzIDcuNDAxMyAxMS45ODE3IDguMTk3MjYgMTIuNzY4OEM4LjU1MTAyIDEzLjExODYgOS41MjM4NiAxMy44MTgzIDkuODc3NjMgMTQuMTY4MUg5Ljk2NjA3TDExLjI5MjcgMTIuODU2M1YxMi43Njg4QzEwLjY3MzYgMTIuMTU2NiA5LjcwMDc1IDExLjM2OTUgOS4xNzAxIDEwLjkzMjNaIiBmaWxsPSIjMDBDOERDIj48L3BhdGg+PHBhdGggZD0iTTE4LjQ1NjQgOC43NDUzNkMxNy40ODM2IDYuMTIxNzEgMTQuOTE4OCA0LjI4NTE2IDEyLjAwMDMgNC4yODUxNkM4LjU1MTEgNC4yODUxNiA1LjgwOTQ1IDYuODIxMzUgNS4yNzg4MSA5Ljk2OTczQzUuNTQ0MTMgOS45Njk3MyA1LjgwOTQ1IDkuODgyMjggNi4xNjMyMSA5Ljg4MjI4QzYuNTE2OTcgOS44ODIyOCA2Ljk1OTE3IDkuOTY5NzMgNy4zMTI5NCA5Ljk2OTczQzcuNzU1MTQgNy43ODMzNiA5LjcwMDgyIDYuMjA5MTcgMTIuMDAwMyA2LjIwOTE3QzEzLjk0NiA2LjIwOTE3IDE1LjYyNjMgNy4zNDYwOCAxNi40MjIzIDkuMDA3NzNDMTYuNDIyMyA5LjAwNzczIDE2LjUxMDcgOS4wOTUxOCAxNi41MTA3IDkuMDA3NzNDMTcuMTI5OCA4LjkyMDI3IDE3LjgzNzMgOC43NDUzNiAxOC40NTY0IDguNzQ1MzZDMTguNDU2NCA4LjgzMjgyIDE4LjQ1NjQgOC44MzI4MiAxOC40NTY0IDguNzQ1MzZaIiBmaWxsPSIjMDA2RUZGIj48L3BhdGg+PC9zdmc+',
  kodo: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjFlbSIgc3R5bGU9ImZsZXg6bm9uZTtsaW5lLWhlaWdodDoxIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIxZW0iIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPlFpbml1PC90aXRsZT48cGF0aCBkPSJNMjMuMTExIDQuNmEuOTE0LjkxNCAwIDAwLS44NjEuMTYxQTEzLjQ0MyAxMy40NDMgMCAwMTcuOTQ3IDguODk3TDcuMzggNi44MzFhMS4wNzYgMS4wNzYgMCAwMC0xLjIxMS0uNjk4bC4yNyAyLjE4Yy0xLjgxNi0uODI3LTIuMzEzLS45NDYtMy41ODctMi40NUMyLjY3NCA1LjcyOSAxLjI2MyA0LjQ3Mi44OSA0LjZhMTEuOTA2IDExLjkwNiAwIDAwNS44OTIgNi40OTdsLjczOCA1Ljk3cy4zMyAyLjI4NiAyLjQ3MyAyLjI4Nmg0LjU4NmMyLjE0NCAwIDIuNDc0LTIuMjg2IDIuNDc0LTIuMjg2bC41MTgtNC4yOGMtMS4zOTMtLjExLTIuMjY4Ljg1Ny0yLjU0NiAxLjgxNC0uNDY1IDEuNjE0LS40NjUgMS43MTYtLjU1NyAxLjk5OC0uMTg4LjU3NS0uODA2LjY0NC0uODA2LjY0NGgtMi43NTNzLS42MTctLjA3LS44MDYtLjY0NGMtLjEyLS4zNzEtLjcyNy0yLjU0LTEuMzM1LTQuNzRBMTEuODc3IDExLjg3NyAwIDAwMjMuMTEgNC41OTlWNC42eiIgZmlsbD0iIzA2QUVFRiI+PC9wYXRoPjwvc3ZnPg==',
  uss: 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4KPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjEwNC4xNDUgNDQuMTYwIDQzMC43MjIgMTUyLjY2MiIgd2lkdGg9IjQzMSIgaGVpZ2h0PSIxNTMiIHJvbGU9ImltZyIgYXJpYS1sYWJlbD0i5Y+I5ouN5LqRIExvZ28iPgo8dGl0bGU+5Y+I5ouN5LqRIExvZ288L3RpdGxlPgo8cGF0aCBkPSJNIDE3My4wMDAsMTkyLjc2NCBDIDE3NS40MDAsMTkyLjg5OSAxODMuMDAwLDE5My4wNjUgMTg2LjAwMCwxOTIuODIyIEMgMTg5LjAwMCwxOTIuNTc5IDE5NS40ODAsMTkxLjM1MCAxOTguMDAwLDE5MC43NDAgQyAyMDAuNTIwLDE5MC4xMzAgMjA1LjQ0MCwxODguMzIyIDIwNy4wMDAsMTg3LjczNiBDIDIwOC41NjAsMTg3LjE1MCAyMDkuODAwLDE4Ni40NjUgMjExLjAwMCwxODUuODU2IEMgMjEyLjIwMCwxODUuMjQ2IDIxNS40NDAsMTgzLjYyMiAyMTcuMDAwLDE4Mi42NTYgQyAyMTguNTYwLDE4MS42OTEgMjIyLjUxOCwxNzguOTcxIDIyNC4wMDAsMTc3LjgxMiBDIDIyNS40ODIsMTc2LjY1MyAyMjcuOTIzLDE3NC40MTcgMjI5LjM1MCwxNzMuMDAwIEMgMjMwLjc3OCwxNzEuNTgzIDIzNC4xNjQsMTY4LjI4MCAyMzUuODk1LDE2Ni4wMDAgQyAyMzcuNjI2LDE2My43MjAgMjQyLjIzNiwxNTYuODgwIDI0My43NzUsMTU0LjAwMCBDIDI0NS4zMTMsMTUxLjEyMCAyNDcuODg2LDE0NC40MDAgMjQ4LjcxNSwxNDIuMDAwIEMgMjQ5LjU0NSwxMzkuNjAwIDI1MC4zMjMsMTM1LjkyMCAyNTAuNjg5LDEzNC4wMDAgQyAyNTEuMDU1LDEzMi4wODAgMjUxLjYzOCwxMjguMjgwIDI1MS43NjUsMTI2LjAwMCBDIDI1MS44OTEsMTIzLjcyMCAyNTEuOTc3LDExNy43NjAgMjUxLjc0MywxMTUuMDAwIEMgMjUxLjUwOSwxMTIuMjQwIDI1MC4yOTgsMTA1LjI4MCAyNDkuODEyLDEwMy4wMDAgQyAyNDkuMzI1LDEwMC43MjAgMjQ4LjU0Myw5OC4xNjAgMjQ3LjY4OSw5Ni4wMDAgQyAyNDYuODM0LDkzLjg0MCAyNDQuMDA4LDg3LjQwMCAyNDIuNjkxLDg1LjAwMCBDIDI0MS4zNzMsODIuNjAwIDIzOC4zNTAsNzguMDgxIDIzNi43MDcsNzYuMDAwIEMgMjM1LjA2NCw3My45MTkgMjMxLjAwNSw2OS41NDMgMjI5LjAwMCw2Ny42NTkgQyAyMjYuOTk1LDY1Ljc3NiAyMjEuNjgwLDYxLjU1OSAyMjAuMDAwLDYwLjMwMyBDIDIxOC4zMjAsNTkuMDQ4IDIxNS45NjAsNTcuNjQ3IDIxNS4wMDAsNTcuMTk1IEMgMjE0LjA0MCw1Ni43NDMgMjEyLjYwMCw1Ni41NDYgMjEyLjAwMCw1Ni41MzcgQyAyMTEuNDAwLDU2LjUyOSAyMTAuNTkwLDU2LjcwNiAyMTAuMDAwLDU3LjEyMiBDIDIwOS40MTAsNTcuNTM3IDIwOC4yMTIsNTguNTQxIDIwNy4wODQsNjAuMDAwIEMgMjA0LjgwNCw2Mi45NDkgMTkzLjM5NCw3OC41NzUgMTkxLjAwMCw4MS42OTUgQyAxODkuNDE1LDgzLjc2MiAxODguMTM5LDg1LjI0MyAxODcuMTMyLDg2LjAwMCBDIDE4Ni4xMjQsODYuNzU3IDE4NC4xODEsODcuNzM4IDE4Mi42MDYsODguMDAwIEMgMTgxLjAzMCw4OC4yNjIgMTc1Ljg3Myw4Ny45MTAgMTc0LjAwMCw4OC4xODcgQyAxNzIuMTI3LDg4LjQ2NCAxNjguODAwLDg5LjQ2MyAxNjcuMDAwLDkwLjMxMCBDIDE2NS4yMDAsOTEuMTU4IDE2MC40MTQsOTQuMjA3IDE1OS4wMDAsOTUuMjQ5IEMgMTU3LjU4Niw5Ni4yOTIgMTU2LjAyNCw5OC4wNzAgMTU1LjIxMyw5OS4wMDAgQyAxNTQuNDAxLDk5LjkzMCAxNTIuOTU1LDEwMS44MDAgMTUyLjIzOSwxMDMuMDAwIEMgMTUxLjUyMywxMDQuMjAwIDE0OS44NDksMTA3LjA4MCAxNDkuMjQ2LDEwOS4wMDAgQyAxNDguNjQ0LDExMC45MjAgMTQ3LjQ1NCwxMTcuNDQwIDE0Ny4yMTgsMTE5LjAwMCBDIDE0Ny4wMTUsMTIwLjMzNSAxNDcuMTY3LDEyMS40MDAgMTQ3LjI3NSwxMjIuMDAwIEMgMTQ3LjM4MiwxMjIuNjAwIDE0Ny41NDgsMTIzLjM5MCAxNDguMTE1LDEyNC4wMDAgQyAxNDguNjgyLDEyNC42MTAgMTUxLjMwNCwxMjYuMzYzIDE1Mi4wMDAsMTI3LjA4MyBDIDE1Mi42OTYsMTI3LjgwMyAxNTMuNjcyLDEyOS4wMTggMTUzLjkxMiwxMzAuMDAwIEMgMTU0LjE1MiwxMzAuOTgyIDE1NC4zMjIsMTM0LjE4OCAxNTQuMDAwLDEzNS4yNjggQyAxNTMuNjc4LDEzNi4zNDggMTUyLjA2OSwxMzguMzE0IDE1MS4yMjksMTM5LjAwMCBDIDE1MC4zODksMTM5LjY4NiAxNDguMDA3LDE0MC44NjYgMTQ3LjAwMCwxNDAuOTg2IEMgMTQ1Ljk5MywxNDEuMTA2IDE0My42NDUsMTQwLjM1OCAxNDIuODM1LDE0MC4wMDAgQyAxNDIuMDI1LDEzOS42NDIgMTQwLjcwOSwxMzguNDgwIDE0MC4yNDYsMTM4LjAwMCBDIDEzOS43ODQsMTM3LjUyMCAxMzkuMTk5LDEzNi42MDAgMTM4Ljk4MCwxMzYuMDAwIEMgMTM4Ljc2MCwxMzUuNDAwIDEzOC40MTIsMTMzLjc3MCAxMzguNDE1LDEzMy4wMDAgQyAxMzguNDE3LDEzMi4yMzAgMTM4LjcwMSwxMzAuNDI1IDEzOS4wMDAsMTI5LjU4NSBDIDEzOS4yOTksMTI4Ljc0NSAxNDAuNjY4LDEyNy4zOTkgMTQwLjkwOCwxMjYuMDAwIEMgMTQxLjE0OCwxMjQuNjAxIDE0MC44NjksMTE5LjY2MyAxNDEuMDAwLDExNy45MjcgQyAxNDEuMTMxLDExNi4xOTAgMTQxLjUyMCwxMTMuMjg0IDE0Mi4wMDAsMTExLjUyNyBDIDE0Mi40ODAsMTA5Ljc3MCAxNDQuMjgwLDEwNC44OTIgMTQ1LjAwMCwxMDMuMjg2IEMgMTQ1LjcyMCwxMDEuNjgxIDE0Ni44NzMsOTkuNjIxIDE0OC4wMDAsOTguMTQ3IEMgMTQ5LjEyNyw5Ni42NzMgMTUzLjE1OCw5Mi4yMTggMTU0LjM5Myw5MS4wMDAgQyAxNTUuNjI3LDg5Ljc4MiAxNTcuMTc5LDg4LjcyMCAxNTguMjkwLDg4LjAwMCBDIDE1OS40MDAsODcuMjgwIDE2MS45MTMsODUuNzIwIDE2My42NDUsODUuMDAwIEMgMTY1LjM3Nyw4NC4yODAgMTcwLjc2MCw4Mi40MDUgMTcyLjcyMyw4Mi4wMDAgQyAxNzQuNjg2LDgxLjU5NSAxNzguNzY3LDgxLjc3MyAxODAuMDAwLDgxLjYyNCBDIDE4MS4yMzMsODEuNDc0IDE4Mi4xOTUsODEuMzA3IDE4My4wMDAsODAuNzUyIEMgMTgzLjgwNSw4MC4xOTggMTg1LjI2NSw3OC44ODUgMTg2LjcwNyw3Ny4wMDAgQyAxODkuMDcyLDczLjkxMCAyMDIuNzA1LDU1LjAwMCAyMDIuNzA1LDU1LjAwMCBDIDIwMi43MDUsNTUuMDAwIDIwMi41MjYsNTMuNDQxIDIwMi4zMjIsNTMuMDAwIEMgMjAyLjExNyw1Mi41NTkgMjAxLjAwMCw1MS4zMjQgMjAxLjAwMCw1MS4zMjQgQyAyMDEuMDAwLDUxLjMyNCAxOTUuNjgwLDQ5LjcxNiAxOTQuMDAwLDQ5LjM0OSBDIDE5Mi4zMjAsNDguOTgxIDE4OS40MDAsNDguNDA1IDE4Ny4wMDAsNDguMjYzIEMgMTg0LjYwMCw0OC4xMjAgMTc3LjAwMCw0Ny45MjUgMTc0LjAwMCw0OC4xNjAgQyAxNzEuMDAwLDQ4LjM5NSAxNjQuNTIwLDQ5LjYxMyAxNjIuMDAwLDUwLjIxOSBDIDE1OS40ODAsNTAuODI1IDE1NC42ODAsNTIuNTcwIDE1My4wMDAsNTMuMjExIEMgMTUxLjMyMCw1My44NTEgMTQ5LjIwMCw1NC45NTMgMTQ4LjAwMCw1NS41NTcgQyAxNDYuODAwLDU2LjE2MCAxNDQuNDQwLDU3LjMzNCAxNDMuMDAwLDU4LjIzOCBDIDE0MS41NjAsNTkuMTQyIDEzNy42ODAsNjEuNzYxIDEzNi4wMDAsNjMuMDkxIEMgMTM0LjMyMCw2NC40MjEgMTMwLjU0NSw2Ny43NzYgMTI5LjAwMCw2OS4zMjUgQyAxMjcuNDU1LDcwLjg3NCAxMjQuNTQ0LDc0LjExOSAxMjMuMTI1LDc2LjAwMCBDIDEyMS43MDUsNzcuODgxIDExOC4zNTEsODIuOTYwIDExNy4xNzAsODUuMDAwIEMgMTE1Ljk5MCw4Ny4wNDAgMTE0LjAwOCw5MS4zMjAgMTEzLjI4Nyw5My4wMDAgQyAxMTIuNTY2LDk0LjY4MCAxMTEuNjU1LDk3LjMyMCAxMTEuMTYyLDk5LjAwMCBDIDExMC42NjksMTAwLjY4MCAxMDkuNTM1LDEwNS4yMDAgMTA5LjE4MCwxMDcuMDAwIEMgMTA4LjgyNiwxMDguODAwIDEwOC4zMzIsMTExLjcyMCAxMDguMjA4LDExNC4wMDAgQyAxMDguMDg0LDExNi4yODAgMTA4LjAyNiwxMjMuNjAwIDEwOC4xNDUsMTI2LjAwMCBDIDEwOC4yNjUsMTI4LjQwMCAxMDguNzE1LDEzMS43MjAgMTA5LjIwMSwxMzQuMDAwIEMgMTA5LjY4NywxMzYuMjgwIDExMS4yMzYsMTQyLjM2MCAxMTIuMTkyLDE0NS4wMDAgQyAxMTMuMTQ5LDE0Ny42NDAgMTE1Ljg2MiwxNTMuNjAwIDExNy4xNzQsMTU2LjAwMCBDIDExOC40ODcsMTU4LjQwMCAxMjEuNDc0LDE2Mi44ODkgMTIzLjEzNCwxNjUuMDAwIEMgMTI0Ljc5MywxNjcuMTExIDEyOS4zMzYsMTcxLjk1NSAxMzEuMDAwLDE3My41OTUgQyAxMzIuNjY0LDE3NS4yMzUgMTM1LjU2MCwxNzcuNTY3IDEzNy4wMDAsMTc4LjY2NyBDIDEzOC40NDAsMTc5Ljc2NyAxNDIuMDQwLDE4Mi4xMzggMTQzLjAwMCwxODIuNzU5IEMgMTQzLjg2MCwxODMuMzE2IDE0NC40MDAsMTgzLjY0MyAxNDUuMDAwLDE4My44NDcgQyAxNDUuNjAwLDE4NC4wNTIgMTQ3LjQwMCwxODQuNDYxIDE0OC4wMDAsMTg0LjQ2MSBDIDE0OC42MDAsMTg0LjQ2MSAxNDkuNDI0LDE4NC4yNjQgMTUwLjAwMCwxODMuODQ5IEMgMTUwLjU3NiwxODMuNDM0IDE1MS43MDcsMTgyLjQyNyAxNTIuODAxLDE4MS4wMDAgQyAxNTUuMDgxLDE3OC4wMjcgMTY2LjYxOCwxNjIuMTk4IDE2OS4wMDAsMTU5LjA3OCBDIDE3MC40OTQsMTU3LjEyMCAxNzEuNjkwLDE1NS43MjcgMTcyLjY1MCwxNTUuMDAwIEMgMTczLjYxMCwxNTQuMjczIDE3NS4zOTgsMTUzLjI4NiAxNzcuMDAwLDE1My4wMjAgQyAxNzguNjAyLDE1Mi43NTMgMTg0LjA4MCwxNTMuMDY4IDE4Ni4wMDAsMTUyLjc3OSBDIDE4Ny45MjAsMTUyLjQ5MCAxOTEuNTYwLDE1MS4yMDAgMTkzLjAwMCwxNTAuNjA5IEMgMTk0LjQ0MCwxNTAuMDE4IDE5Ni42MTQsMTQ4Ljg4OSAxOTguMDAwLDE0Ny44NTYgQyAxOTkuMzg2LDE0Ni44MjIgMjAzLjI2MSwxNDMuNDIzIDIwNC41NTAsMTQyLjAwMCBDIDIwNS44MzgsMTQwLjU3NyAyMDguMDIwLDEzNy4yMDAgMjA4LjczOCwxMzYuMDAwIEMgMjA5LjQ1NSwxMzQuODAwIDIxMC4xNjMsMTMyLjk2MCAyMTAuNTI4LDEzMi4wMDAgQyAyMTAuODkzLDEzMS4wNDAgMjExLjU0MywxMjkuMzIwIDIxMS43ODAsMTI4LjAwMCBDIDIxMi4wMTgsMTI2LjY4MCAyMTIuNTAxLDEyMi4zMjAgMjEyLjUwNywxMjEuMDAwIEMgMjEyLjUxNCwxMTkuNjgwIDIxMi4zNzUsMTE3Ljg0MCAyMTEuODMzLDExNy4wMDAgQyAyMTEuMjkxLDExNi4xNjAgMjA4LjY5MCwxMTQuNzAxIDIwNy45OTAsMTE0LjAwMCBDIDIwNy4yOTAsMTEzLjI5OSAyMDYuMjM5LDExMi4xOTQgMjA2LjAwMCwxMTEuMTYwIEMgMjA1Ljc2MSwxMTAuMTI2IDIwNS43MDYsMTA2LjQ4MSAyMDYuMDAwLDEwNS4zODIgQyAyMDYuMjk0LDEwNC4yODMgMjA3LjYyNCwxMDIuNjQ2IDIwOC40NTEsMTAyLjAwMCBDIDIwOS4yNzgsMTAxLjM1NCAyMTEuODY1LDEwMC4xMjIgMjEyLjg5MSwxMDAuMDAwIEMgMjEzLjkxNiw5OS44NzggMjE2LjIwNSwxMDAuNjIzIDIxNy4wMDAsMTAwLjk4MyBDIDIxNy43OTUsMTAxLjM0MyAyMTkuMDM5LDEwMi40NjkgMjE5LjUxOSwxMDMuMDAwIEMgMjE5Ljk5OSwxMDMuNTMxIDIyMC43OTYsMTA0LjY4OSAyMjEuMDAwLDEwNS40MDkgQyAyMjEuMjA0LDEwNi4xMjkgMjIxLjIxNSwxMDguMzE0IDIyMS4yMTUsMTA5LjAwMCBDIDIyMS4yMTUsMTA5LjY4NiAyMjEuMjQ2LDExMC41MjYgMjIxLjAwMCwxMTEuMTI2IEMgMjIwLjc1NCwxMTEuNzI2IDIxOS40NTQsMTEzLjQxNSAyMTkuMTY4LDExNC4wMDAgQyAyMTguODgyLDExNC41ODUgMjE4LjY2MiwxMTUuMTYwIDIxOC42MTYsMTE2LjAwMCBDIDIxOC41NzEsMTE2Ljg0MCAyMTguODYzLDExOS40NzAgMjE4Ljc4OSwxMjEuMDAwIEMgMjE4LjcxNSwxMjIuNTMwIDIxOC40NTUsMTI2Ljc4NyAyMTguMDAwLDEyOC43NDggQyAyMTcuNTQ1LDEzMC43MDggMjE1Ljg0MCwxMzUuNTE0IDIxNS4wMDAsMTM3LjM0MSBDIDIxNC4xNjAsMTM5LjE2OCAyMTEuOTYwLDE0Mi42MzIgMjExLjAwMCwxNDMuOTc0IEMgMjEwLjA0MCwxNDUuMzE3IDIwNy45NjcsMTQ3LjU2NCAyMDcuMDAwLDE0OC41MjcgQyAyMDYuMDMzLDE0OS40OTEgMjA0LjIzOCwxNTEuMTAzIDIwMi45NDIsMTUyLjAwMCBDIDIwMS42NDYsMTUyLjg5NyAxOTguMDkxLDE1NS4xNjAgMTk2LjE5NywxNTYuMDAwIEMgMTk0LjMwNCwxNTYuODQwIDE4OS4xMDgsMTU4LjYwMCAxODcuMTY0LDE1OS4wMDAgQyAxODUuMjIwLDE1OS40MDAgMTgxLjIyMCwxNTkuMTkxIDE4MC4wMDAsMTU5LjMzMyBDIDE3OC43ODAsMTU5LjQ3NCAxNzcuODI2LDE1OS42MjAgMTc3LjAwMCwxNjAuMTgwIEMgMTc2LjE3NCwxNjAuNzQwIDE3NC42MjYsMTYyLjA2OSAxNzMuMTE1LDE2NC4wMDAgQyAxNzAuNzg1LDE2Ni45NzggMTU5LjQ5NCwxODIuMzYwIDE1Ny41NzgsMTg1LjAwMCBDIDE1Ny4yOTEsMTg1LjM5NiAxNTcuMTgxLDE4NS42NDAgMTU3LjE1MCwxODYuMDAwIEMgMTU3LjEyMCwxODYuMzYwIDE1Ny4xMDIsMTg3LjU0NCAxNTcuMzI0LDE4OC4wMDAgQyAxNTcuNTQ2LDE4OC40NTYgMTU5LjAwMCwxODkuNzk4IDE1OS4wMDAsMTg5Ljc5OCBDIDE1OS4wMDAsMTg5Ljc5OCAxNjQuMzIwLDE5MS4zMzYgMTY2LjAwMCwxOTEuNjkxIEMgMTY3LjY4MCwxOTIuMDQ3IDE3MC42MDAsMTkyLjYyOCAxNzMuMDAwLDE5Mi43NjQgWiBNIDM2Mi4wMDAsMTY1Ljc5MSBDIDM2Mi4wMDAsMTY1Ljc5MSAzNjMuMjgwLDE2Ni4xMzcgMzY0LjAwMCwxNjYuMTM4IEMgMzY0LjcyMCwxNjYuMTM4IDM2Ny4xNjAsMTY1Ljk1NyAzNjguMDAwLDE2NS43OTUgQyAzNjguODQwLDE2NS42MzQgMzcwLjA0MCwxNjUuMjY0IDM3MS4wMDAsMTY0Ljc5MCBDIDM3MS45NjAsMTY0LjMxNyAzNzUuMDY3LDE2Mi41NDYgMzc2LjAwMCwxNjEuODUxIEMgMzc2LjkzMywxNjEuMTU2IDM3OC4yMjcsMTU5LjcwMiAzNzguNzc2LDE1OS4wMDAgQyAzNzkuMzI0LDE1OC4yOTggMzgwLjE5OSwxNTYuODQwIDM4MC41NjksMTU2LjAwMCBDIDM4MC45MzksMTU1LjE2MCAzODEuNzMxLDE1My44ODcgMzgxLjg1OSwxNTIuMDAwIEMgMzgyLjA2NCwxNDkuMDAwIDM4Mi4yNzMsMTMxLjAwMCAzODIuMjczLDEzMS4wMDAgQyAzODIuMjczLDEzMS4wMDAgMzgyLjc5MywxMzAuMjIxIDM4My4wMDAsMTMwLjA4MSBDIDM4My4yMDcsMTI5Ljk0MiAzODMuNTM4LDEyOS44NzQgMzg0LjAwMCwxMjkuODQxIEMgMzg1LjA4MCwxMjkuNzYyIDM5Mi4wMDAsMTI5LjQyNyAzOTIuMDAwLDEyOS40MjcgQyAzOTIuMDAwLDEyOS40MjcgMzkzLjYwMCwxMjcuNzcxIDM5My44MDMsMTI3LjAwMCBDIDM5NC4wMDcsMTI2LjIyOSAzOTMuOTExLDEyMy43MDIgMzkzLjY5NCwxMjMuMDAwIEMgMzkzLjQ3OCwxMjIuMjk4IDM5Mi4wMDAsMTIxLjE0OSAzOTIuMDAwLDEyMS4xNDkgQyAzOTIuMDAwLDEyMS4xNDkgMzg1LjIwMywxMjEuMzA1IDM4NC4wMDAsMTIxLjA0NyBDIDM4Mi43OTcsMTIwLjc4OSAzODEuOTc1LDExOS4wMDAgMzgxLjk3NSwxMTkuMDAwIEMgMzgxLjk3NSwxMTkuMDAwIDM4Mi4wMDAsMTAxLjc5OSAzODIuMDAwLDEwMS43OTkgQyAzODIuMDAwLDEwMS43OTkgMzgzLjUwNywxMDAuMDAwIDM4My41MDcsMTAwLjAwMCBDIDM4My41MDcsMTAwLjAwMCAzOTIuMDAwLDk5Ljc5NSAzOTIuMDAwLDk5Ljc5NSBDIDM5Mi4wMDAsOTkuNzk1IDM5My40MDAsOTguNTc1IDM5My42MjIsOTguMDAwIEMgMzkzLjg0NSw5Ny40MjUgMzkzLjg2NCw5NS42MDAgMzkzLjg1OCw5NS4wMDAgQyAzOTMuODUyLDk0LjQwMCAzOTMuNzk2LDkzLjQ0NiAzOTMuNTc0LDkzLjAwMCBDIDM5My4zNTEsOTIuNTU0IDM5Mi4wMDAsOTEuMjgwIDM5Mi4wMDAsOTEuMjgwIEMgMzkyLjAwMCw5MS4yODAgMzg0LjAwMCw5MS4wODggMzg0LjAwMCw5MS4wODggQyAzODQuMDAwLDkxLjA4OCAzODIuNjA1LDkwLjI1MSAzODIuMzYwLDkwLjAwMCBDIDM4Mi4xMTUsODkuNzQ5IDM4MS45NzIsODkuNDg1IDM4MS45NTUsODkuMDAwIEMgMzgxLjkwMiw4Ny40NDAgMzgxLjkzNyw3OC41NjAgMzgxLjkxNyw3Ny4wMDAgQyAzODEuOTEyLDc2LjU0NyAzODEuOTA0LDc2LjIxNiAzODEuNzk0LDc2LjAwMCBDIDM4MS42ODQsNzUuNzg0IDM4MS40NTUsNzUuMzQzIDM4MS4wMDAsNzUuMTk5IEMgMzgwLjU0NSw3NS4wNTYgMzc4LjcyMCw3NC44MTUgMzc4LjAwMCw3NC44MDUgQyAzNzcuMjgwLDc0Ljc5NCAzNzUuNTQ2LDc0Ljg0OSAzNzUuMDAwLDc1LjExMiBDIDM3NC40NTQsNzUuMzc2IDM3My40NDcsNzcuMDAwIDM3My40NDcsNzcuMDAwIEMgMzczLjQ0Nyw3Ny4wMDAgMzczLjAwMCw5MC4zMDggMzczLjAwMCw5MC4zMDggQyAzNzMuMDAwLDkwLjMwOCAzNzIuMDAwLDkxLjA2MSAzNzIuMDAwLDkxLjA2MSBDIDM3Mi4wMDAsOTEuMDYxIDM2My4wMDAsOTEuMTc4IDM2My4wMDAsOTEuMTc4IEMgMzYzLjAwMCw5MS4xNzggMzYxLjM3Miw5Mi4xODEgMzYxLjE0OCw5My4wMDAgQyAzNjAuOTI1LDkzLjgxOSAzNjEuMTM5LDk4LjAwMCAzNjEuMTM5LDk4LjAwMCBDIDM2MS4xMzksOTguMDAwIDM2MS43NzcsOTguOTExIDM2Mi4wMDAsOTkuMTMzIEMgMzYyLjIyMyw5OS4zNTQgMzYzLjAwMCw5OS44NDYgMzYzLjAwMCw5OS44NDYgQyAzNjMuMDAwLDk5Ljg0NiAzNzIuMDAwLDk5Ljk2MCAzNzIuMDAwLDk5Ljk2MCBDIDM3Mi4wMDAsOTkuOTYwIDM3Mi45NDEsMTAwLjYzNSAzNzMuMDkxLDEwMS4wMDAgQyAzNzMuMjQyLDEwMS4zNjUgMzczLjI1NywxMDIuMDk3IDM3My4yNTUsMTAzLjAwMCBDIDM3My4yNDgsMTA1LjI4MCAzNzMuMDMyLDEyMC4wMDAgMzczLjAzMiwxMjAuMDAwIEMgMzczLjAzMiwxMjAuMDAwIDM3MS43MDgsMTIxLjAwMCAzNzEuNzA4LDEyMS4wMDAgQyAzNzEuNzA4LDEyMS4wMDAgMzYzLjAwMCwxMjEuMTE3IDM2My4wMDAsMTIxLjExNyBDIDM2My4wMDAsMTIxLjExNyAzNjEuMzQ0LDEyMi4xNzQgMzYxLjEyNSwxMjMuMDAwIEMgMzYwLjkwNiwxMjMuODI2IDM2MS4xNzMsMTI4LjAwMCAzNjEuMTczLDEyOC4wMDAgQyAzNjEuMTczLDEyOC4wMDAgMzYxLjY2MSwxMjguNjgzIDM2Mi4wMDAsMTI4Ljg5OCBDIDM2Mi4zMzksMTI5LjExMyAzNjMuMDE5LDEyOS42ODkgMzY0LjAwMCwxMjkuNzkyIEMgMzY1LjI1OCwxMjkuOTI1IDM3Mi40ODcsMTMwLjAwMCAzNzIuNDg3LDEzMC4wMDAgQyAzNzIuNDg3LDEzMC4wMDAgMzczLjIxOCwxMzEuMDM4IDM3My4yNDEsMTMyLjAwMCBDIDM3My4zMDMsMTM0LjU1OCAzNzMuMDAwLDE1MS4zMjEgMzczLjAwMCwxNTEuMzIxIEMgMzczLjAwMCwxNTEuMzIxIDM3MS40NjEsMTU0LjA0NiAzNzEuMDAwLDE1NC42MDcgQyAzNzAuNTM5LDE1NS4xNjkgMzY5LjYyMiwxNTUuNzEzIDM2OS4xNjIsMTU2LjAwMCBDIDM2OC43MDIsMTU2LjI4NyAzNjguMDI3LDE1Ni43MzMgMzY3LjE2OCwxNTcuMDAwIEMgMzY2LjMwOCwxNTcuMjY3IDM2Mi4wMDAsMTU4LjIyNiAzNjIuMDAwLDE1OC4yMjYgQyAzNjIuMDAwLDE1OC4yMjYgMzYxLjIzOSwxNTkuMDAwIDM2MS4yMzksMTU5LjAwMCBDIDM2MS4yMzksMTU5LjAwMCAzNjAuOTk5LDE2My4xODUgMzYxLjA5MSwxNjQuMDAwIEMgMzYxLjE4MiwxNjQuODE1IDM2Mi4wMDAsMTY1Ljc5MSAzNjIuMDAwLDE2NS43OTEgWiBNIDQzMy44ODcsNzcuMDAwIEMgNDMzLjgxMSw3Ni4yMDMgNDMzLjM0Niw3NS42MzUgNDMzLjAwMCw3NS4zNTYgQyA0MzIuNjU0LDc1LjA3NyA0MzEuOTUwLDc0LjcwNCA0MzEuMDAwLDc0LjY3NSBDIDQyOC4yNDAsNzQuNTkwIDQxMi43NjAsNzQuNTk3IDQxMC4wMDAsNzQuNjQ5IEMgNDA5LjA3Nyw3NC42NjcgNDA4LjM0OSw3NC45NDYgNDA4LjAwMCw3NS4xMDkgQyA0MDcuNjUxLDc1LjI3MSA0MDcuMjY5LDc1LjY1MyA0MDcuMDg4LDc2LjAwMCBDIDQwNi45MDgsNzYuMzQ3IDQwNi41NTQsNzcuNDAwIDQwNi40OTgsNzguMDAwIEMgNDA2LjQ0Miw3OC42MDAgNDA2LjQ0NCw4MC40MTIgNDA2LjYyNCw4MS4wMDAgQyA0MDYuODA0LDgxLjU4OCA0MDcuNTk1LDgyLjYxNCA0MDguMDAwLDgyLjg5NyBDIDQwOC40MDUsODMuMTc5IDQwOS4wNzcsODMuMzM5IDQxMC4wMDAsODMuMzU2IEMgNDEyLjc2MCw4My40MDggNDI4LjE2NCw4My40OTIgNDMxLjAwMCw4My4zMzAgQyA0MzIuMzI2LDgzLjI1NCA0MzMuNjM0LDgyLjAwMCA0MzMuNjM0LDgyLjAwMCBDIDQzMy42MzQsODIuMDAwIDQzMy45NjMsNzcuNzk3IDQzMy44ODcsNzcuMDAwIFogTSAyNjkuMTM5LDE2NS4wMDAgQyAyNjkuMzMyLDE2NS4zMzkgMjcwLjAwMCwxNjUuODI2IDI3MC4wMDAsMTY1LjgyNiBDIDI3MC4wMDAsMTY1LjgyNiAyNzIuNTYwLDE2Ni4wNzIgMjc0LjAwMCwxNjUuODE1IEMgMjc1LjQ0MCwxNjUuNTU5IDI4MC40NDAsMTY0LjE3NSAyODIuMDAwLDE2My42ODggQyAyODMuNTYwLDE2My4yMDEgMjg1LjA4MCwxNjIuNzAwIDI4Ny4wMDAsMTYxLjc1NiBDIDI4OC45MjAsMTYwLjgxMiAyOTUuMDAwLDE1Ny44MDQgMjk4LjAwMCwxNTUuODE5IEMgMzAxLjAwMCwxNTMuODM0IDMxMi4wMDAsMTQ1LjIxMyAzMTIuMDAwLDE0NS4yMTMgQyAzMTIuMDAwLDE0NS4yMTMgMzEzLjE1MywxNDUuNDU1IDMxMy44NzMsMTQ2LjAwMCBDIDMxNC41OTMsMTQ2LjU0NSAzMTYuNTQ1LDE0OC41ODkgMzE4LjAwMCwxNDkuNzUyIEMgMzE5LjQ1NSwxNTAuOTE2IDMyNC4yMDAsMTU0LjQ4NCAzMjYuMDAwLDE1NS42OTcgQyAzMjcuODAwLDE1Ni45MDkgMzMxLjIwMCwxNTguODkzIDMzMy4wMDAsMTU5Ljg1NSBDIDMzNC44MDAsMTYwLjgxNyAzMzkuMzIwLDE2Mi45OTMgMzQxLjAwMCwxNjMuNzEzIEMgMzQyLjY4MCwxNjQuNDM0IDM0Ni4wNDAsMTY1LjYwMCAzNDcuMDAwLDE2NS44NTggQyAzNDcuODY5LDE2Ni4wOTIgMzQ4LjYyNCwxNjUuOTY1IDM0OS4wMDAsMTY1Ljg2MiBDIDM0OS4zNzYsMTY1Ljc1OSAzNTAuMTMzLDE2NS4wMDAgMzUwLjEzMywxNjUuMDAwIEMgMzUwLjEzMywxNjUuMDAwIDM1MS42MTAsMTYxLjcyMCAzNTEuNzg5LDE2MS4wMDAgQyAzNTEuOTY4LDE2MC4yODAgMzUxLjcxOSwxNTkuMzIwIDM1MS42MjUsMTU5LjAwMCBDIDM1MS41MzAsMTU4LjY4MCAzNTEuMzc0LDE1OC41MDIgMzUxLjAwMCwxNTguMzMwIEMgMzQ5LjY5MywxNTcuNzMwIDM0Mi44NjUsMTU1LjAwMCAzNDAuNzMyLDE1NC4wMDAgQyAzMzguNjAwLDE1My4wMDAgMzM1LjMwOSwxNTEuMzIwIDMzMy4yMjgsMTUwLjAwMCBDIDMzMS4xNDgsMTQ4LjY4MCAzMjUuMTAxLDE0NC4zNTcgMzIzLjM5NCwxNDMuMDAwIEMgMzIxLjY4NiwxNDEuNjQzIDMxOS4wMDAsMTM4LjY4OSAzMTkuMDAwLDEzOC42ODkgQyAzMTkuMDAwLDEzOC42ODkgMzE4LjgzNiwxMzcuNjQxIDMxOS4yNjEsMTM3LjAwMCBDIDMxOS45NTAsMTM1Ljk1NyAzMjMuNDg3LDEzMS44MDAgMzI0Ljc0OSwxMzAuMDAwIEMgMzI2LjAxMSwxMjguMjAwIDMyOC40NDcsMTI0LjUyMCAzMjkuNzc3LDEyMi4wMDAgQyAzMzEuMTA3LDExOS40ODAgMzM0Ljc1OCwxMTEuNjQwIDMzNS44MzQsMTA5LjAwMCBDIDMzNi45MDksMTA2LjM2MCAzMzguMTQ0LDEwMi4yODAgMzM4Ljc0MCwxMDAuMDAwIEMgMzM5LjMzNiw5Ny43MjAgMzQwLjUzMSw5Mi4yODAgMzQwLjgwMSw5MC4wMDAgQyAzNDEuMDcwLDg3LjcyMCAzNDEuMDgyLDgyLjMzNyAzNDAuOTg2LDgxLjAwMCBDIDM0MC45MTAsNzkuOTQwIDM0MC4zNTgsNzkuMTk3IDM0MC4wMDAsNzguODU0IEMgMzM5LjY0Miw3OC41MTIgMzM4Ljk1NSw3OC4xNTcgMzM4LjAwMCw3OC4xNDUgQyAzMzEuMjgwLDc4LjA1OSAyOTAuNzIwLDc4LjEwOCAyODQuMDAwLDc4LjE0MiBDIDI4My4wOTEsNzguMTQ3IDI4Mi40MjMsNzguMjEwIDI4Mi4wMDAsNzguNDMzIEMgMjgxLjU3Nyw3OC42NTYgMjgwLjY3OSw3OS4yMTIgMjgwLjQ3Niw4MC4wMDAgQyAyODAuMjcyLDgwLjc4OCAyODAuMTI0LDg0LjE3OSAyODAuMzA3LDg1LjAwMCBDIDI4MC40ODksODUuODIxIDI4Mi4wMDAsODYuODQyIDI4Mi4wMDAsODYuODQyIEMgMjgyLjAwMCw4Ni44NDIgMzMwLjAwMCw4Ni45MjYgMzMwLjAwMCw4Ni45MjYgQyAzMzAuMDAwLDg2LjkyNiAzMzEuNzM5LDg4LjAwMCAzMzEuNzM5LDg4LjAwMCBDIDMzMS43MzksODguMDAwIDMzMi4xOTYsODkuMTA4IDMzMi4wMjMsOTAuMDAwIEMgMzMxLjY5NSw5MS43MDAgMzI5Ljg0Myw5OS41MDkgMzI5LjAwMCwxMDIuMTY4IEMgMzI4LjE1NywxMDQuODI3IDMyNS44NDAsMTEwLjI2MCAzMjUuMDAwLDExMi4xNTkgQyAzMjQuMTYwLDExNC4wNTkgMzIyLjk2MywxMTYuMzYyIDMyMi4wMDMsMTE4LjAwMCBDIDMyMS4wNDMsMTE5LjYzOCAzMTcuOTkwLDEyNC4zNzAgMzE3LjAwMCwxMjUuODEwIEMgMzE2LjAxMCwxMjcuMjUwIDMxNC4zNTMsMTI5LjM5OSAzMTMuNzUzLDEzMC4wMDAgQyAzMTMuMTUzLDEzMC42MDEgMzEyLjAwMCwxMzAuODE4IDMxMi4wMDAsMTMwLjgxOCBDIDMxMi4wMDAsMTMwLjgxOCAzMTAuNjAwLDEyOS43OTcgMzEwLjAwMCwxMjkuMDg5IEMgMzA5LjQwMCwxMjguMzgxIDMwOC4wODAsMTI2LjczMSAzMDcuMDAwLDEyNC45MjAgQyAzMDUuOTIwLDEyMy4xMDkgMzAyLjIwMCwxMTYuNjI2IDMwMS4wMDAsMTE0LjAwMCBDIDI5OS44MDAsMTExLjM3NCAyOTcuNjYzLDEwNS4yMDAgMjk3LjAwMCwxMDMuMDQwIEMgMjk2LjMzNywxMDAuODgwIDI5NS45NTYsOTcuMDE5IDI5NS40NzYsOTYuMDAwIEMgMjk0Ljk5Niw5NC45ODEgMjkzLjc3Nyw5NC42NTQgMjkzLjAwMCw5NC41NDggQyAyOTIuMjIzLDk0LjQ0MiAyODkuNjMxLDk0Ljk0MCAyODkuMDAwLDk1LjExNCBDIDI4OC4zNjksOTUuMjg4IDI4Ny45NjcsOTUuNzc0IDI4Ny43NDUsOTYuMDAwIEMgMjg3LjUyMiw5Ni4yMjYgMjg3LjIxMSw5Ni42NDAgMjg3LjE0Nyw5Ny4wMDAgQyAyODcuMDg0LDk3LjM2MCAyODcuMDI2LDk4LjEyMCAyODcuMjE3LDk5LjAwMCBDIDI4Ny40NzcsMTAwLjIwMCAyODguNzEzLDEwNS4wODAgMjg5LjMxMiwxMDcuMDAwIEMgMjg5LjkxMSwxMDguOTIwIDI5MS4xMzUsMTEyLjYwMCAyOTIuMjA5LDExNS4wMDAgQyAyOTMuMjgzLDExNy40MDAgMjk2LjcyNSwxMjQuNDA3IDI5OC4yNjAsMTI3LjAwMCBDIDI5OS43OTUsMTI5LjU5MyAzMDUuMDAwLDEzNi42MTEgMzA1LjAwMCwxMzYuNjExIEMgMzA1LjAwMCwxMzYuNjExIDMwNS4wNTgsMTM5LjAwMCAzMDUuMDU4LDEzOS4wMDAgQyAzMDUuMDU4LDEzOS4wMDAgMjk4LjgxMiwxNDQuNTYwIDI5Ni44ODQsMTQ2LjAwMCBDIDI5NC45NTYsMTQ3LjQ0MCAyOTAuOTkyLDE0OS45MjAgMjg4Ljk5MiwxNTEuMDAwIEMgMjg2Ljk5MiwxNTIuMDgwIDI4Mi40OTYsMTU0LjIwMiAyODAuMjE3LDE1NS4wMDAgQyAyNzcuOTM4LDE1NS43OTggMjcwLjAwMCwxNTcuNjUxIDI3MC4wMDAsMTU3LjY1MSBDIDI3MC4wMDAsMTU3LjY1MSAyNjguNjAzLDE1OS4zNTggMjY4LjQxMCwxNjAuMDAwIEMgMjY4LjIxNywxNjAuNjQyIDI2OC4zMDQsMTYyLjQwMCAyNjguMzkxLDE2My4wMDAgQyAyNjguNDc5LDE2My42MDAgMjY4Ljk0NiwxNjQuNjYxIDI2OS4xMzksMTY1LjAwMCBaIE0gNDY3LjEwOCw4NC4wMDAgQyA0NjcuMTA4LDg0LjQ1MiA0NjcuMDgzLDg0Ljc2NiA0NjcuMTkwLDg1LjAwMCBDIDQ2Ny4yOTcsODUuMjM0IDQ2Ny42NjMsODUuNzI2IDQ2OC4wMDAsODUuOTUyIEMgNDY4LjMzNyw4Ni4xNzkgNDY5LjAwNiw4Ni44NzEgNDcwLjAwMCw4Ni44OTAgQyA0NzUuNzYwLDg3LjAwMSA1MTAuMzYwLDg2LjkwOCA1MTYuMDAwLDg2Ljg3NiBDIDUxNi40NjMsODYuODc0IDUxNi43MzUsODYuODU2IDUxNy4wMDAsODYuNjMxIEMgNTE3LjI2NSw4Ni40MDYgNTE4LjAxNCw4NS42NzYgNTE4LjIwNiw4NS4wMDAgQyA1MTguMzk4LDg0LjMyNCA1MTguNjU4LDgxLjcyMCA1MTguNjAxLDgxLjAwMCBDIDUxOC41NDMsODAuMjgwIDUxOC4wNDEsNzkuMzQ3IDUxNy43MjksNzkuMDAwIEMgNTE3LjQxNiw3OC42NTMgNTE2Ljg3NSw3OC4xMjUgNTE2LjAwMCw3OC4xMDggQyA1MTAuMjczLDc3Ljk5OSA0NzUuNjQwLDc4LjA4MyA0NzAuMDAwLDc4LjA5MSBDIDQ2OS41NDksNzguMDkxIDQ2OS4zMzcsNzcuOTQxIDQ2OS4wMDAsNzguMTcxIEMgNDY4LjY2Myw3OC40MDAgNDY3LjQxNiw3OS4zMDAgNDY3LjE4OSw4MC4wMDAgQyA0NjYuOTYyLDgwLjcwMCA0NjcuMTA4LDgzLjQwMCA0NjcuMTA4LDg0LjAwMCBaIE0gMzk4LjAwMCwxNjUuMjc4IEMgMzk4LjM0OCwxNjUuNTA2IDM5OS4wNTgsMTY1Ljg4NCA0MDAuMDAwLDE2NS44OTUgQyA0MDMuNjAwLDE2NS45MzggNDIzLjkyMCwxNjUuOTA5IDQyOC4wMDAsMTY1LjYzNSBDIDQzMC44NDMsMTY1LjQ0MyA0MzIuOTIwLDE2NC4wNzYgNDM0LjAwMCwxNjMuNjEwIEMgNDM1LjA4MCwxNjMuMTQ0IDQzNi4xNzgsMTYyLjQyNSA0MzcuMDAwLDE2MS43NTIgQyA0MzcuODIyLDE2MS4wNzkgNDQwLjE1MSwxNTguODEwIDQ0MC44NTEsMTU4LjAwMCBDIDQ0MS41NTIsMTU3LjE5MCA0NDIuMzc2LDE1NS45NjAgNDQyLjgzNSwxNTUuMDAwIEMgNDQzLjI5NSwxNTQuMDQwIDQ0NC40MzIsMTUwLjk2MCA0NDQuNjgyLDE1MC4wMDAgQyA0NDQuOTMxLDE0OS4wNDAgNDQ0LjkwOSwxNDguMzU0IDQ0NC45MTUsMTQ3LjAwMCBDIDQ0NC45NDIsMTQwLjE2MCA0NDQuOTIwLDk5LjYwMCA0NDQuOTA4LDkzLjAwMCBDIDQ0NC45MDcsOTIuNTQ4IDQ0NS4wMzksOTIuMzAwIDQ0NC44MTAsOTIuMDAwIEMgNDQ0LjU4MSw5MS43MDAgNDQzLjAwMCw5MC41MDMgNDQzLjAwMCw5MC41MDMgQyA0NDMuMDAwLDkwLjUwMyA0MDUuMjgwLDkwLjI4MCA0MDAuMDAwLDkwLjI2OCBDIDM5OS41NDYsOTAuMjY3IDM5OS4zNDUsOTAuMTkyIDM5OS4wMDAsOTAuMzk5IEMgMzk4LjY1NSw5MC42MDcgMzk3LjEyMSw5Mi4wMDAgMzk3LjEyMSw5Mi4wMDAgQyAzOTcuMTIxLDkyLjAwMCAzOTYuOTc4LDE1My4zNjAgMzk2Ljk3NiwxNjIuMDAwIEMgMzk2Ljk3NiwxNjIuOTAyIDM5Ni45ODAsMTYzLjYwNyAzOTcuMTAzLDE2NC4wMDAgQyAzOTcuMjI2LDE2NC4zOTMgMzk3LjY1MiwxNjUuMDUxIDM5OC4wMDAsMTY1LjI3OCBaIE0gNDA2LjAwMCwxMjAuMTMxIEMgNDA1LjgyMiwxMTkuNzczIDQwNS41NDEsMTE4Ljk4MyA0MDUuNTE1LDExOC4wMDAgQyA0MDUuNDU4LDExNS44MjQgNDA1LjQ3MywxMDQuMTYwIDQwNS41MjQsMTAyLjAwMCBDIDQwNS41NDUsMTAxLjA4MSA0MDUuNzYzLDEwMC4zNDQgNDA1Ljk0MCwxMDAuMDAwIEMgNDA2LjExNyw5OS42NTYgNDA3LjAwMCw5OS4xMzIgNDA3LjAwMCw5OS4xMzIgQyA0MDcuMDAwLDk5LjEzMiA0MzAuNTM1LDk4Ljg0OCA0MzQuMDAwLDk4Ljk1MiBDIDQzNC45NjUsOTguOTgxIDQzNS44NzIsMTAwLjAwMCA0MzUuODcyLDEwMC4wMDAgQyA0MzUuODcyLDEwMC4wMDAgNDM2LjExOCwxMTYuNjAwIDQzNi4xMjEsMTE5LjAwMCBDIDQzNi4xMjIsMTE5LjQ2MSA0MzYuMDMyLDExOS43ODcgNDM1Ljg5NywxMjAuMDAwIEMgNDM1Ljc2MywxMjAuMjEzIDQzNS4wMDAsMTIwLjc3OCA0MzUuMDAwLDEyMC43NzggQyA0MzUuMDAwLDEyMC43NzggNDExLjM2MCwxMjEuMDQ3IDQwOC4wMDAsMTIxLjA3MSBDIDQwNy41NDgsMTIxLjA3NCA0MDcuMjQwLDEyMS4wOTQgNDA3LjAwMCwxMjAuOTgxIEMgNDA2Ljc2MCwxMjAuODY4IDQwNi4xNzgsMTIwLjQ4OSA0MDYuMDAwLDEyMC4xMzEgWiBNIDUzMC4zNzcsMTExLjAwMCBDIDUzMC4wMzMsMTEwLjc2NSA1MjkuMTUzLDExMC4wNTUgNTI4LjAwMCwxMTAuMDQzIEMgNTE5LjA3NSwxMDkuOTQ1IDQ1Ni4wMDAsMTEwLjE4OCA0NTYuMDAwLDExMC4xODggQyA0NTYuMDAwLDExMC4xODggNDU1LjI5OCwxMTAuNzgzIDQ1NS4xODQsMTExLjAwMCBDIDQ1NS4wNjksMTExLjIxNyA0NTUuMDUwLDExMS41NDYgNDU1LjA0NSwxMTIuMDAwIEMgNDU1LjAzNywxMTIuNzIwIDQ1NS4xMjAsMTE3LjAwMCA0NTUuMTIwLDExNy4wMDAgQyA0NTUuMTIwLDExNy4wMDAgNDU3LjAwMCwxMTguNTUyIDQ1Ny4wMDAsMTE4LjU1MiBDIDQ1Ny4wMDAsMTE4LjU1MiA0NzYuMjEzLDExOC43MTIgNDc5LjAwMCwxMTguNzY1IEMgNDc5LjU2MiwxMTguNzc2IDQ3OS45ODIsMTE4Ljg1MiA0ODAuMjI4LDExOS4wMDAgQyA0ODAuNDczLDExOS4xNDggNDgxLjA0NSwxMjAuMDAwIDQ4MS4wNDUsMTIwLjAwMCBDIDQ4MS4wNDUsMTIwLjAwMCA0ODAuNjc4LDEyMS43MzggNDgwLjAxMCwxMjMuMDAwIEMgNDc4LjEwMiwxMjYuNjAwIDQ2Ni45NzksMTQ2LjI4MCA0NjUuMTQ3LDE1MC4wMDAgQyA0NjQuMzQ3LDE1MS42MjMgNDY0Ljc0MywxNTMuMTYwIDQ2NC43MzgsMTU0LjAwMCBDIDQ2NC43MzMsMTU0Ljg0MCA0NjQuODIyLDE1Ni4xNjAgNDY1LjEwNCwxNTcuMDAwIEMgNDY1LjM4NywxNTcuODQwIDQ2Ni4zODcsMTYwLjEwMiA0NjcuMDk0LDE2MS4wMDAgQyA0NjcuODAyLDE2MS44OTggNDcwLjA1MSwxNjMuODk2IDQ3MS4wMDAsMTY0LjQ4NiBDIDQ3MS45NDksMTY1LjA3NSA0NzMuMDkwLDE2NS44NDggNDc1LjAwMCwxNjUuOTA5IEMgNDgwLjUyMCwxNjYuMDg3IDUxMS42MDAsMTY1Ljk4OCA1MTcuMDAwLDE2NS45NjQgQyA1MTguMzU1LDE2NS45NTggNTE5LjUyMCwxNjUuODM1IDUyMC4wMDAsMTY1LjcxMiBDIDUyMC40ODAsMTY1LjU4OSA1MjAuNjc4LDE2NS4yNjIgNTIxLjAwMCwxNjQuOTM2IEMgNTIxLjMyMiwxNjQuNjExIDUyMi40OTMsMTYzLjgzMiA1MjIuNjg2LDE2My4wMDAgQyA1MjIuODc5LDE2Mi4xNjggNTIzLjQ0NiwxNjAuMDg4IDUyMi42MDgsMTU4LjAwMCBDIDUyMS41NDgsMTU1LjM2MCA1MTUuMTI4LDE0My4yNjkgNTEzLjg1NSwxNDEuMDAwIEMgNTEzLjI2OSwxMzkuOTU3IDUxMi4wMDAsMTM5LjA5NSA1MTIuMDAwLDEzOS4wOTUgQyA1MTIuMDAwLDEzOS4wOTUgNTA5LjYwMCwxMzkuMDgzIDUwOS4wMDAsMTM5LjIyNyBDIDUwOC40MDAsMTM5LjM3MSA1MDcuNDIxLDEzOS45NjEgNTA3LjAwMCwxNDAuMjkzIEMgNTA2LjU3OSwxNDAuNjI2IDUwNS43MDIsMTQxLjY3NSA1MDUuNDk1LDE0Mi4wMDAgQyA1MDUuMjg3LDE0Mi4zMjUgNTA1LjI2OSwxNDMuMDAwIDUwNS4yNjksMTQzLjAwMCBDIDUwNS4yNjksMTQzLjAwMCA1MTAuMzAwLDE1Mi45OTYgNTExLjAwMCwxNTQuNTU2IEMgNTExLjI2NiwxNTUuMTUwIDUxMS4xNjEsMTU1LjcwNyA1MTEuMDk5LDE1Ni4wMDAgQyA1MTEuMDM3LDE1Ni4yOTMgNTEwLjQ4MywxNTcuMDAwIDUxMC40ODMsMTU3LjAwMCBDIDUxMC40ODMsMTU3LjAwMCA0NzYuMDAwLDE1Ny4wOTQgNDc2LjAwMCwxNTcuMDk0IEMgNDc2LjAwMCwxNTcuMDk0IDQ3NC4yOTMsMTU2LjIxNyA0NzQuMDAwLDE1NS43MjUgQyA0NzMuNzA3LDE1NS4yMzQgNDczLjU2MCwxNTMuMDAwIDQ3My41NjAsMTUzLjAwMCBDIDQ3My41NjAsMTUzLjAwMCA0ODkuOTAxLDEyNC4wODUgNDkyLjM1NCwxMjAuMDAwIEMgNDkyLjgwNSwxMTkuMjQ5IDQ5My41NjIsMTE5LjEwOCA0OTQuMDAwLDExOC45NjAgQyA0OTQuNDM4LDExOC44MTEgNDk1LjA5NiwxMTguNzcwIDQ5Ni4wMDAsMTE4Ljc2MyBDIDUwMC4wODAsMTE4LjczMSA1MjguMDAwLDExOC42OTIgNTI4LjAwMCwxMTguNjkyIEMgNTI4LjAwMCwxMTguNjkyIDUzMC43NjIsMTE3LjAwMCA1MzAuNzYyLDExNy4wMDAgQyA1MzAuNzYyLDExNy4wMDAgNTMwLjkxNCwxMTIuNzIwIDUzMC44NjcsMTEyLjAwMCBDIDUzMC44MzUsMTExLjUwMCA1MzAuNzIxLDExMS4yMzUgNTMwLjM3NywxMTEuMDAwIFogTSA0MzYuMDAwLDEzMC43NDkgQyA0MzYuMDAwLDEzMC43NDkgNDM2LjAxNCwxNDkuMDAwIDQzNi4wMTQsMTQ5LjAwMCBDIDQzNi4wMTQsMTQ5LjAwMCA0MzMuODE2LDE1My4wMzkgNDMyLjczNCwxNTQuMDAwIEMgNDMxLjY1MywxNTQuOTYxIDQyOS44OTQsMTU2LjY2NiA0MjcuMDAwLDE1Ny4wMTAgQyA0MjMuOTEyLDE1Ny4zNzcgNDA3LjAwMCwxNTcuMDU3IDQwNy4wMDAsMTU3LjA1NyBDIDQwNy4wMDAsMTU3LjA1NyA0MDYuMDAwLDE1Ni4zNzMgNDA2LjAwMCwxNTYuMzczIEMgNDA2LjAwMCwxNTYuMzczIDQwNS41NDYsMTU0LjUzMyA0MDUuNTE0LDE1My4wMDAgQyA0MDUuNDU2LDE1MC4xOTUgNDA1LjQ1NiwxMzUuNzI0IDQwNS41MTQsMTMzLjAwMCBDIDQwNS41NDEsMTMxLjc2NyA0MDYuMDAwLDEzMC4zMDMgNDA2LjAwMCwxMzAuMzAzIEMgNDA2LjAwMCwxMzAuMzAzIDQwNy4wNzQsMTI5LjgzNSA0MDguMDAwLDEyOS44MTkgQyA0MTEuMzYwLDEyOS43NjIgNDMwLjcyOCwxMjkuODAyIDQzNC4wMDAsMTI5LjgyNCBDIDQzNC41NzcsMTI5LjgyOCA0MzUuMDMwLDEyOS44ODkgNDM1LjI3MCwxMzAuMDAwIEMgNDM1LjUxMCwxMzAuMTExIDQzNi4wMDAsMTMwLjc0OSA0MzYuMDAwLDEzMC43NDkgWiIgZmlsbD0iIzAwQTBGRiIgZmlsbC1ydWxlPSJldmVub2RkIiBjbGlwLXJ1bGU9ImV2ZW5vZGQiLz4KPC9zdmc+',
  sftp: 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiA/PjwhRE9DVFlQRSBzdmcgIFBVQkxJQyAnLS8vVzNDLy9EVEQgU1ZHIDEuMS8vRU4nICAnaHR0cDovL3d3dy53My5vcmcvR3JhcGhpY3MvU1ZHLzEuMS9EVEQvc3ZnMTEuZHRkJz48c3ZnIGVuYWJsZS1iYWNrZ3JvdW5kPSJuZXcgMCAwIDUwIDUwIiBpZD0iTGF5ZXJfMSIgdmVyc2lvbj0iMS4xIiB2aWV3Qm94PSIwIDAgNTAgNTAiIHhtbDpzcGFjZT0icHJlc2VydmUiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgeG1sbnM6eGxpbms9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkveGxpbmsiPjxnPjxwYXRoIGQ9Ik0zNS4zMDgwMSw0Ni4xNDMwNUgxNC42OTE5M2MtMC45Mjg3NiwwLTEuNjgxNjctMC43NTI5MS0xLjY4MTY3LTEuNjgxNjd2MCAgIGMwLTAuOTI4NzYsMC43NTI5MS0xLjY4MTY3LDEuNjgxNjctMS42ODE2N2gyMC42MTYwOWMwLjkyODc2LDAsMS42ODE2NywwLjc1MjkxLDEuNjgxNjcsMS42ODE2N3YwICAgQzM2Ljk4OTY5LDQ1LjM5MDE0LDM2LjIzNjc3LDQ2LjE0MzA1LDM1LjMwODAxLDQ2LjE0MzA1eiIgZmlsbD0iIzY1Njc2NiIvPjxwYXRoIGQ9Ik0yNi42ODE2NCw0NC4yODEyM1YzNC4xNTMzMmMwLTAuOTI4NzctMC43NTI5LTEuNjgxNjctMS42ODE2Ny0xLjY4MTY3cy0xLjY4MTY3LDAuNzUyOS0xLjY4MTY3LDEuNjgxNjcgICB2MTAuMTI3OTFIMjYuNjgxNjR6IiBmaWxsPSIjNjU2NzY2Ii8+PHBhdGggZD0iTTQ4LjE3NjAxLDMyLjI4NTYzVjguODQ5MzZjMC0yLjA1OTM0LTEuNjY5NDMtMy43Mjg3Ny0zLjcyODc3LTMuNzI4NzdIMjUuNTE4NDIgICBjLTEuMTg2NiwwLTIuMzAyMzYtMC41NjQ3Ny0zLjAwNDkzLTEuNTIxMDNsLTAuNzkyNDEtMS4wNzg1M0MyMS4wMTg1MiwxLjU2NDc3LDE5LjkwMjc2LDEsMTguNzE2MTYsMUg1LjU1MjcgICBDMy40OTMzNiwxLDEuODIzOTMsMi42Njk0MywxLjgyMzkzLDQuNzI4Nzd2MjcuNTU2ODZjMCwyLjA1OTM0LDEuNjY5NDMsMy43Mjg3NywzLjcyODc3LDMuNzI4NzdoMzguODk0NTQgICBDNDYuNTA2NTgsMzYuMDE0NCw0OC4xNzYwMSwzNC4zNDQ5Nyw0OC4xNzYwMSwzMi4yODU2M3oiIGZpbGw9IiNGRkM5NjYiLz48Zz48Zz48cGF0aCBkPSJNMTUuMDM3OCwxOC4zODM1M2MtMC4xMjczMSwwLjEwNDY4LTAuMTkxNDQsMC4yNDQyNS0wLjE5MTQ0LDAuNDE3NzYgICAgIGMwLDAuMTczNTIsMC4wNzgyNywwLjMxMTIsMC4yMzM4NywwLjQxMzA1YzAuMTU2NTQsMC4xMDI3OSwwLjUxNzczLDAuMjIzNSwxLjA4MzU1LDAuMzYzMDcgICAgIGMwLjU2NTgyLDAuMTM5NTcsMS4wMDUyOCwwLjM0Nzk4LDEuMzE3NDIsMC42MjYxN2MwLjMxMzA5LDAuMjc5MTQsMC40Njk2MywwLjY4NTU5LDAuNDY5NjMsMS4yMjAyOSAgICAgYzAsMC41MzQ3LTAuMjAwODcsMC45Njc1NS0wLjYwMTY2LDEuMzAwNDVjLTAuNDAwNzksMC4zMzI4OS0wLjkyNzk1LDAuNDk4ODctMS41ODE0NywwLjQ5ODg3ICAgICBjLTAuOTQzOTgsMC0xLjc5NDYtMC4zNDk4Ny0yLjU1MDkxLTEuMDQ4NjZsMC43OTMwOS0wLjk3MjI3YzAuNjQzMTUsMC41NjI5OSwxLjIzNzI2LDAuODQ0MDIsMS43ODMyOCwwLjg0NDAyICAgICBjMC4yNDQyNSwwLDAuNDM1NjgtMC4wNTI4MSwwLjU3NTI1LTAuMTU3NDljMC4xMzk1Ny0wLjEwNTYyLDAuMjA5MzUtMC4yNDgwMiwwLjIwOTM1LTAuNDI3MTkgICAgIGMwLTAuMTc4MjMtMC4wNzQ1LTAuMzIwNjMtMC4yMjE2MS0wLjQyNjI1Yy0wLjE0ODA2LTAuMTA0NjgtMC40NDEzNC0wLjIxMTI0LTAuODc4OTEtMC4zMTk2OSAgICAgYy0wLjY5NDA3LTAuMTY1MDMtMS4yMDE0My0wLjM3OTEtMS41MjIwNi0wLjY0NDA5Yy0wLjMyMTU4LTAuMjY0MDUtMC40ODE4OS0wLjY3ODk5LTAuNDgxODktMS4yNDQ4MSAgICAgYzAtMC41NjU4MiwwLjIwMjc1LTEuMDAyNDUsMC42MDkyLTEuMzA4OTNjMC40MDY0NS0wLjMwNzQzLDAuOTEzOC0wLjQ2MTE1LDEuNTIzLTAuNDYxMTUgICAgIGMwLjM5Nzk2LDAsMC43OTU5MiwwLjA2ODg0LDEuMTkzODgsMC4yMDQ2NGMwLjM5Nzk2LDAuMTM2NzQsMC43NDUsMC4zMzAwNiwxLjA0MDE3LDAuNTc5OTdsLTAuNjczMzMsMC45NzIyNyAgICAgYy0wLjUxNzczLTAuMzkyMy0xLjA1MjQzLTAuNTg4NDYtMS42MDQxLTAuNTg4NDZDMTUuMzQwNTIsMTguMjI1MSwxNS4xNjYwNiwxOC4yNzc5MSwxNS4wMzc4LDE4LjM4MzUzeiIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0yNC4wMzE1MywxNy4xOTM0MnYxLjE2ODQyaC0yLjc2MzA5djEuMjg4MTloMi42MjczdjEuMTY4NDJoLTIuNjI3M3YyLjMzNjg0aC0xLjMzMDYydi01Ljk2MTg3SDI0LjAzMTUzICAgICB6IiBmaWxsPSIjRkZGRkZGIi8+PHBhdGggZD0iTTI4LjUzNTQ3LDE4LjM0NDg3djQuODEwNDJoLTEuMzMwNjJ2LTQuODEwNDJoLTEuNjg4OTh2LTEuMTUxNDVoNC43MDc2M3YxLjE1MTQ1SDI4LjUzNTQ3eiIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0zNi4xNTUyLDE3LjcyNjI0YzAuNDE3NzYsMC4zNTU1MiwwLjYyNzEyLDAuOTAxNTQsMC42MjcxMiwxLjYzODA1ICAgICBjMCwwLjczNjUxLTAuMjE1MDEsMS4yNzQ5OC0wLjY0NDA5LDEuNjE2MzZjLTAuNDI5MDgsMC4zNDA0NC0xLjA4NDQ5LDAuNTExMTMtMS45NjUyOSwwLjUxMTEzSDMzLjM3ODl2MS42NjM1MWgtMS4zMjk2OCAgICAgdi01Ljk2MTg3aDIuMTA1OEMzNS4wNzA3MSwxNy4xOTM0MiwzNS43Mzc0MywxNy4zNzA3MSwzNi4xNTUyLDE3LjcyNjI0eiBNMzUuMTc5MTUsMjAuMDcxNTcgICAgIGMwLjE1ODQzLTAuMTc5MTgsMC4yMzg1OS0wLjQ0MDQsMC4yMzg1OS0wLjc4NDYxYzAtMC4zNDMyNy0wLjEwMzc0LTAuNTg4NDYtMC4zMTEyLTAuNzMzNjggICAgIGMtMC4yMDc0Ny0wLjE0NDI4LTAuNTI5OTktMC4yMTY5LTAuOTY4NS0wLjIxNjlIMzMuMzc4OXYyLjAwMzk1aDAuODk1ODlDMzQuNzE4MDEsMjAuMzQwMzMsMzUuMDE5NzgsMjAuMjUwNzQsMzUuMTc5MTUsMjAuMDcxNTcgICAgIHoiIGZpbGw9IiNGRkZGRkYiLz48L2c+PC9nPjxjaXJjbGUgY3g9IjI0Ljk5OTk3IiBjeT0iNDQuNDYxMzgiIGZpbGw9IiNFQzZFNjIiIHI9IjQuNTM4NjIiLz48L2c+PC9zdmc+',
  ftp: 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4KPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciCiAgICAgdmVyc2lvbj0iMS4xIgogICAgIHZpZXdCb3g9IjAgMCA1MCA1MCIKICAgICB3aWR0aD0iNTAiCiAgICAgaGVpZ2h0PSI1MCIKICAgICBhcmlhLWxhYmVsbGVkYnk9InRpdGxlIGRlc2MiCiAgICAgcm9sZT0iaW1nIj4KICA8dGl0bGUgaWQ9InRpdGxlIj5GVFA8L3RpdGxlPgogIDxkZXNjIGlkPSJkZXNjIj5BIHllbGxvdyBmb2xkZXItc3R5bGUgRlRQIHByb3RvY29sIGljb24gd2l0aCBhIGdyYXkgc3RhbmQgYW5kIHJlZCBzdGF0dXMgaW5kaWNhdG9yLjwvZGVzYz4KCiAgPGc+CiAgICA8cGF0aAogICAgICBkPSJNMzUuMzA4MDEsNDYuMTQzMDVIMTQuNjkxOTNjLTAuOTI4NzYsMC0xLjY4MTY3LTAuNzUyOTEtMS42ODE2Ny0xLjY4MTY3djBjMC0wLjkyODc2LDAuNzUyOTEtMS42ODE2NywxLjY4MTY3LTEuNjgxNjdoMjAuNjE2MDljMC45Mjg3NiwwLDEuNjgxNjcsMC43NTI5MSwxLjY4MTY3LDEuNjgxNjd2MEMzNi45ODk2OSw0NS4zOTAxNCwzNi4yMzY3Nyw0Ni4xNDMwNSwzNS4zMDgwMSw0Ni4xNDMwNXoiCiAgICAgIGZpbGw9IiM2NTY3NjYiLz4KCiAgICA8cGF0aAogICAgICBkPSJNMjYuNjgxNjQsNDQuMjgxMjNWMzQuMTUzMzJjMC0wLjkyODc3LTAuNzUyOS0xLjY4MTY3LTEuNjgxNjctMS42ODE2N3MtMS42ODE2NywwLjc1MjktMS42ODE2NywxLjY4MTY3djEwLjEyNzkxSDI2LjY4MTY0eiIKICAgICAgZmlsbD0iIzY1Njc2NiIvPgoKICAgIDxwYXRoCiAgICAgIGQ9Ik00OC4xNzYwMSwzMi4yODU2M1Y4Ljg0OTM2YzAtMi4wNTkzNC0xLjY2OTQzLTMuNzI4NzctMy43Mjg3Ny0zLjcyODc3SDI1LjUxODQyYy0xLjE4NjYsMC0yLjMwMjM2LTAuNTY0NzctMy4wMDQ5My0xLjUyMTAzbC0wLjc5MjQxLTEuMDc4NTNDMjEuMDE4NTIsMS41NjQ3NywxOS45MDI3NiwxLDE4LjcxNjE2LDFINS41NTI3QzMuNDkzMzYsMSwxLjgyMzkzLDIuNjY5NDMsMS44MjM5Myw0LjcyODc3djI3LjU1Njg2YzAsMi4wNTkzNCwxLjY2OTQzLDMuNzI4NzcsMy43Mjg3NywzLjcyODc3aDM4Ljg5NDU0QzQ2LjUwNjU4LDM2LjAxNDQsNDguMTc2MDEsMzQuMzQ0OTcsNDguMTc2MDEsMzIuMjg1NjN6IgogICAgICBmaWxsPSIjRkZDOTY2Ii8+CgogICAgPCEtLSBGVFAgbGV0dGVyaW5nLCBjZW50ZXJlZCB3aGlsZSByZXRhaW5pbmcgdGhlIG9yaWdpbmFsIHZlY3RvciBsZXR0ZXJmb3Jtcy4gLS0+CiAgICA8ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgtMy4zNjAxMyAwKSIgZmlsbD0iI0ZGRkZGRiI+CiAgICAgIDxwYXRoIGQ9Ik0yNC4wMzE1MywxNy4xOTM0MnYxLjE2ODQyaC0yLjc2MzA5djEuMjg4MTloMi42MjczdjEuMTY4NDJoLTIuNjI3M3YyLjMzNjg0aC0xLjMzMDYydi01Ljk2MTg3SDI0LjAzMTUzeiIvPgogICAgICA8cGF0aCBkPSJNMjguNTM1NDcsMTguMzQ0ODd2NC44MTA0MmgtMS4zMzA2MnYtNC44MTA0MmgtMS42ODg5OHYtMS4xNTE0NWg0LjcwNzYzdjEuMTUxNDVIMjguNTM1NDd6Ii8+CiAgICAgIDxwYXRoIGQ9Ik0zNi4xNTUyLDE3LjcyNjI0YzAuNDE3NzYsMC4zNTU1MiwwLjYyNzEyLDAuOTAxNTQsMC42MjcxMiwxLjYzODA1YzAsMC43MzY1MS0wLjIxNTAxLDEuMjc0OTgtMC42NDQwOSwxLjYxNjM2Yy0wLjQyOTA4LDAuMzQwNDQtMS4wODQ0OSwwLjUxMTEzLTEuOTY1MjksMC41MTExM0gzMy4zNzg5djEuNjYzNTFoLTEuMzI5Njh2LTUuOTYxODdoMi4xMDU4QzM1LjA3MDcxLDE3LjE5MzQyLDM1LjczNzQzLDE3LjM3MDcxLDM2LjE1NTIsMTcuNzI2MjR6TTM1LjE3OTE1LDIwLjA3MTU3YzAuMTU4NDMtMC4xNzkxOCwwLjIzODU5LTAuNDQwNCwwLjIzODU5LTAuNzg0NjFjMC0wLjM0MzI3LTAuMTAzNzQtMC41ODg0Ni0wLjMxMTItMC43MzM2OGMtMC4yMDc0Ny0wLjE0NDI4LTAuNTI5OTktMC4yMTY5LTAuOTY4NS0wLjIxNjlIMzMuMzc4OXYyLjAwMzk1aDAuODk1ODlDMzQuNzE4MDEsMjAuMzQwMzMsMzUuMDE5NzgsMjAuMjUwNzQsMzUuMTc5MTUsMjAuMDcxNTd6Ii8+CiAgICA8L2c+CgogICAgPGNpcmNsZSBjeD0iMjQuOTk5OTciIGN5PSI0NC40NjEzOCIgcj0iNC41Mzg2MiIgZmlsbD0iI0VDNkU2MiIvPgogIDwvZz4KPC9zdmc+Cg==',
  webdav: 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4KPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciCiAgICAgdmVyc2lvbj0iMS4xIgogICAgIHZpZXdCb3g9IjAgMCA1MCA1MCIKICAgICB3aWR0aD0iNTAiCiAgICAgaGVpZ2h0PSI1MCIKICAgICBhcmlhLWxhYmVsbGVkYnk9InRpdGxlIGRlc2MiCiAgICAgcm9sZT0iaW1nIj4KICA8dGl0bGUgaWQ9InRpdGxlIj5XZWJEQVY8L3RpdGxlPgogIDxkZXNjIGlkPSJkZXNjIj5BIHllbGxvdyBmb2xkZXItc3R5bGUgV2ViREFWIHByb3RvY29sIGljb24gd2l0aCBhIGdyYXkgc3RhbmQgYW5kIHJlZCBzdGF0dXMgaW5kaWNhdG9yLjwvZGVzYz4KCiAgPGc+CiAgICA8cGF0aAogICAgICBkPSJNMzUuMzA4MDEsNDYuMTQzMDVIMTQuNjkxOTNjLTAuOTI4NzYsMC0xLjY4MTY3LTAuNzUyOTEtMS42ODE2Ny0xLjY4MTY3djBjMC0wLjkyODc2LDAuNzUyOTEtMS42ODE2NywxLjY4MTY3LTEuNjgxNjdoMjAuNjE2MDljMC45Mjg3NiwwLDEuNjgxNjcsMC43NTI5MSwxLjY4MTY3LDEuNjgxNjd2MEMzNi45ODk2OSw0NS4zOTAxNCwzNi4yMzY3Nyw0Ni4xNDMwNSwzNS4zMDgwMSw0Ni4xNDMwNXoiCiAgICAgIGZpbGw9IiM2NTY3NjYiLz4KCiAgICA8cGF0aAogICAgICBkPSJNMjYuNjgxNjQsNDQuMjgxMjNWMzQuMTUzMzJjMC0wLjkyODc3LTAuNzUyOS0xLjY4MTY3LTEuNjgxNjctMS42ODE2N3MtMS42ODE2NywwLjc1MjktMS42ODE2NywxLjY4MTY3djEwLjEyNzkxSDI2LjY4MTY0eiIKICAgICAgZmlsbD0iIzY1Njc2NiIvPgoKICAgIDxwYXRoCiAgICAgIGQ9Ik00OC4xNzYwMSwzMi4yODU2M1Y4Ljg0OTM2YzAtMi4wNTkzNC0xLjY2OTQzLTMuNzI4NzctMy43Mjg3Ny0zLjcyODc3SDI1LjUxODQyYy0xLjE4NjYsMC0yLjMwMjM2LTAuNTY0NzctMy4wMDQ5My0xLjUyMTAzbC0wLjc5MjQxLTEuMDc4NTNDMjEuMDE4NTIsMS41NjQ3NywxOS45MDI3NiwxLDE4LjcxNjE2LDFINS41NTI3QzMuNDkzMzYsMSwxLjgyMzkzLDIuNjY5NDMsMS44MjM5Myw0LjcyODc3djI3LjU1Njg2YzAsMi4wNTkzNCwxLjY2OTQzLDMuNzI4NzcsMy43Mjg3NywzLjcyODc3aDM4Ljg5NDU0QzQ2LjUwNjU4LDM2LjAxNDQsNDguMTc2MDEsMzQuMzQ0OTcsNDguMTc2MDEsMzIuMjg1NjN6IgogICAgICBmaWxsPSIjRkZDOTY2Ii8+CgogICAgPHRleHQgeD0iMjUiIHk9IjIyLjMiCiAgICAgICAgICB0ZXh0LWFuY2hvcj0ibWlkZGxlIgogICAgICAgICAgZG9taW5hbnQtYmFzZWxpbmU9Im1pZGRsZSIKICAgICAgICAgIGZpbGw9IiNGRkZGRkYiCiAgICAgICAgICBmb250LWZhbWlseT0iQXJpYWwsIEhlbHZldGljYSwgc2Fucy1zZXJpZiIKICAgICAgICAgIGZvbnQtc2l6ZT0iNy42IgogICAgICAgICAgZm9udC13ZWlnaHQ9IjcwMCIKICAgICAgICAgIGxldHRlci1zcGFjaW5nPSIwIj5XZWJEQVY8L3RleHQ+CgogICAgPGNpcmNsZSBjeD0iMjQuOTk5OTciIGN5PSI0NC40NjEzOCIgcj0iNC41Mzg2MiIgZmlsbD0iI0VDNkU2MiIvPgogIDwvZz4KPC9zdmc+Cg==',
  minio: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjI1MDAiIHdpZHRoPSIxMjM4IiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHhtbG5zOnhsaW5rPSJodHRwOi8vd3d3LnczLm9yZy8xOTk5L3hsaW5rIiB2aWV3Qm94PSItMC4yMzA5OTk5OTk5OTk5OTk5OCAtMTAuMDA3OTk5OTk5OTk5OTg1IDU2Ni40MzkgMTE0Ny45OTIiPjxwYXRoIGQ9Ik0zNTkgMTEzNS40NDJjLTEuMzc1LS43NC0xNi43ODgtMTUuNjctMzQuMjUtMzMuMThMMjkzIDEwNzAuNDI4Vjg2My4zOGMwLTExMy44NzYtLjI4OS0yMDcuMzM2LS42NDEtMjA3LjY5LS42NDktLjY0Ny01Mi42OTIgMjUuNTA4LTIwNS43NzMgMTAzLjQxNS00Ni4xNTIgMjMuNDg4LTg0LjU0OCA0Mi40NjItODUuMzI0IDQyLjE2NC0uOTA2LS4zNDctMS4yMDYtMS4zNTktLjgzNy0yLjgyNy4zMTUtMS4yNTcgMS4wMTgtNi40ODMgMS41NjItMTEuNjE0IDIuNzU0LTI1Ljk4NSAyMy4yNTYtODcuMDI4IDQ1LjAwNi0xMzQgNTkuMjcyLTEyOC4wMDMgMTU1LjE3NC0yMzQuMDg3IDI3Ny4xOS0zMDYuNjE3IDE5LjkxMy0xMS44MzcgMzYuNjQtMjAuNDk0IDM4LjMzNy0xOS44NDMgMS4yOTQuNDk3IDEuNDggMTMuOTcgMS40OCAxMDcuMSAwIDc2LjI4Ny4zMSAxMDYuNTMxIDEuMDkxIDEwNi41MzEuNiAwIDUuMTc0LTIuMTA5IDEwLjE2NS00LjY4NiAzNS4wMDMtMTguMDc5IDYwLjQwOS01MS44NDggNjguOS05MS41OCAyLjg3MS0xMy40MzYgMy4xMy0zNy45MjMuNTM3LTUwLjkxNi00Ljc2My0yMy44NzQtMTUuNzU2LTQ2LjMzNC0zMS4yNTItNjMuODUyLTcuNjUyLTguNjUtMzMuMDU3LTM1LjM2NS03Ny45NDYtODEuOTY2LTY3Ljg3NS03MC40NjItODAuMzAzLTgzLjkzMS04OC4yNTUtOTUuNjUtNS44MzQtOC42LTEwLjg3LTE5LjExMy0xMy45MjItMjkuMDYyLTIuNDQ3LTcuOTc5LTIuNy0xMC4zMDctMi43NTQtMjUuMjg4LS4wNjUtMTguMjg3Ljk3NC0yMy45NzggNi45ODUtMzguMjQ4IDExLjYtMjcuNTM3IDQxLjgyMi01My4yMjMgNjYuOTUxLTU2LjkwMyAxNy42MjctMi41OCAzOS44OTgtMi4wODMgNTQuMzg2IDEuMjE3IDExLjgxIDIuNjkgMzAuOTQyIDE0LjIyNSA0NC4wNTcgMjYuNTYyIDE1LjM5NiAxNC40ODQgMjMuMTQ3IDI2LjA0NSA4MS4wNCAxMjAuODcyIDY4LjMxNSAxMTEuODk4IDc2LjQ2MSAxMjUuNjkyIDc3LjYyOCAxMzEuNDQzIDEuMTU1IDUuNjkyLjMxOSA4LjA5Ny0yLjc5IDguMDI3LTIuNTg5LS4wNTgtMS44MDUuNzQ1LTEyNC44LTEyNy45Ny0xMC43NzQtMTEuMjc1LTI5LjUzNy0zMS4wNzUtNDEuNjk0LTQ0LTMxLjcyOS0zMy43MzEtNDQuODk0LTQ2LjQ0LTUwLjg2My00OS4wOTgtNy42NDEtMy40MDQtMTguMjQyLTMuMjQ4LTI1LjYyNS4zNzgtMTQuNDc2IDcuMTA5LTIxLjMyOCAyMy41MDUtMTUuODY3IDM3Ljk3IDIuNzA4IDcuMTcxLTEuMDY0IDMuMDYxIDg3Ljg3MyA5NS43NSAzOS44NDQgNDEuNTI1IDc1LjgzNCA3OS41NSA3OS45NzkgODQuNSA2Ni44ODUgNzkuODg0IDYxLjQ0NyAxOTguNTgzLTEyLjQ2IDI3MS45OTMtMTYuOTcgMTYuODU1LTMzLjkzNCAyOC40MDMtNjUuMzY0IDQ0LjQ5My0xMC43MjUgNS40OS0yMC45NjIgMTAuODgzLTIyLjc1IDExLjk4NGwtMy4yNSAydjI1Ny45MzRjMCAxNDEuODYzLS4yNzMgMjU4LjY0NC0uNjA3IDI1OS41MTQtLjcwMyAxLjgzMy0xLjAzIDEuODM1LTQuMzkzLjAyNHpNMTgxLjM3IDYzNS4wNTdjODcuNTQ4LTQ0LjkzNiAxMDUuNjE3LTU0LjQ0MiAxMDguMTgzLTU2LjkxMiAxLjYxLTEuNTQ4IDIuMzEyLTMuNzggMi43OTItOC44NTcuOTY5LTEwLjI2My43ODItMTE4LjA5MS0uMjA2LTExOC43MDItMi4xNzYtMS4zNDUtMzguOTUgMzEuMzM4LTYzLjYzOSA1Ni41Ni00Mi42ODIgNDMuNi03OC4zNjUgOTIuODM0LTEwNy43IDE0OC41OTUtMy44MzYgNy4yOTItNi42NTYgMTMuMjU5LTYuMjY3IDEzLjI1OXMzMC40NjctMTUuMjc0IDY2LjgzOC0zMy45NDN6IiBmaWxsPSIjZjhlNmVhIi8+PHBhdGggZD0iTTMyNi43OTQgMTEwMy4yNDdMMjkzIDEwNjkuNDkzVjY1My44MzVsLTYxLjc1IDMxLjIxNmMtMzMuOTYyIDE3LjE3LTk5LjE4OSA1MC4yODEtMTQ0Ljk0NyA3My41ODNDNDAuNTQ1IDc4MS45MzUgMi4zNiA4MDEgMS40NDUgODAxYy0xLjMwMyAwLTEuNTE3LS41NzktLjk4OS0yLjY4LjM3LTEuNDc1IDEuMDY0LTYuMDg4IDEuNTQzLTEwLjI1IDIuMDQ0LTE3Ljc4NyAxNi4yMTItNjQuNDU3IDMwLjE1LTk5LjMxNSA2MC4yODUtMTUwLjc2OCAxNjguNjIzLTI3My42ODUgMzEwLjgtMzUyLjYyMiA5LjA0Ny01LjAyMyAxNy4yMTEtOS4xMzMgMTguMTQzLTkuMTMzLjkzMiAwIDEuOTY3LjcxMiAyLjMwMSAxLjU4Mi4zMzQuODcuNjA3IDQ5LjA1LjYwNyAxMDcuMDY3djEwNS40ODZsMi4yNS0uNjk2YzMuMjUxLTEuMDA1IDguOTgyLTMuOTkgMTYuNTk0LTguNjQ1IDMwLjc0OS0xOC44MDMgNTEuODc5LTQ3Ljc4IDYwLjkwNC04My41MiAyLjUwNi05LjkyOCAyLjcyMS0xMi4zNDUgMi43MzYtMzAuNzc0LjAxNy0yMS4zNTYtLjgxOS0yNy4yMDgtNi4yMTQtNDMuNS0zLjQ1NC0xMC40MzQtMTIuMjkyLTI3LjE4MS0xOS4yMzQtMzYuNDUyLTguMDQzLTEwLjc0LTI1LjA0Ni0yOC43OTktMTEyLjU0LTExOS41MjctMjcuOTk1LTI5LjAzLTUwLjY0Ny01My40OTUtNTUuOTg5LTYwLjQ2OS0yNC4yMTUtMzEuNjE1LTI4Ljg1OS02Ny44NTctMTIuOTg4LTEwMS4zNiA1LjY4NC0xMiAxMS4yOS0xOS43NzcgMjEuMTI0LTI5LjMwNSAxMy4zNjktMTIuOTUzIDMwLjkxLTIyLjY1NyA0NS4yNC0yNS4wMjggMTEuNjc0LTEuOTMgMzAuNzM3LTIuMTY1IDQxLjc4Mi0uNTEyIDI2LjQ1OSAzLjk2IDUxLjA4MyAyMC40ODcgNzEuOTc2IDQ4LjMxIDEwLjgyOCAxNC40MTggNDIuMjI1IDY1LjAxIDExOC4yMjQgMTkwLjQ5NiAyMy4wMiAzOC4wMSAyNi42MzIgNDUuNDkzIDIzLjQ4MiA0OC42NDMtMi43NDYgMi43NDYgMS45NCA3LjQwNy0xMDUuMzk4LTEwNC44NDMtMjIuODU0LTIzLjktNTEuNzA2LTU0LjI1My02NC4xMTYtNjcuNDUzLTMzLjkwMy0zNi4wNjItNDQuMTEtNDUuNzEyLTUxLjEyNi00OC4zMzctMTYuMTItNi4wMy0zMi4zMDEuNDA1LTQwLjM2IDE2LjA1My0zLjgwOCA3LjM5My0zLjg1NiAxNi45MDgtLjEyNiAyNC45OTYgMy4xNTMgNi44NC0xLjU4MiAxLjcyMSA4OC4xNTYgOTUuMjg4IDM5LjU2MiA0MS4yNSA3NC44MyA3OC4zNzUgNzguMzc1IDgyLjUgMjQuNDMyIDI4LjQzNiA0MC44MTQgNjYuMDAxIDQ1Ljc5IDEwNSAyLjA2OSAxNi4yMTQgMS41NjUgNDMuMTE3LTEuMDg1IDU4LTcuNDg0IDQyLjAyOS0yNi42MTUgNzkuMDg4LTU1Ljk5MiAxMDguNDY1LTE4LjI2NSAxOC4yNjYtMzMuMjk0IDI4LjQxNy02OS45NjUgNDcuMjU4bC0yMSAxMC43OS0uNTA1IDI1OS45OTNjLS4yNzcgMTQyLjk5Ny0uNjE1IDI2MC4xMDYtLjc1IDI2MC4yNDQtMS4yMSAxLjIzNC02Ljk4NS00LjA3My0zNi40NS0zMy41MDN6TTE4NC43NSA2MzMuOTNjOTMuNDE2LTQ3Ljg4MiAxMDIuMzQ3LTUyLjYyMiAxMDUuNTAxLTU2LjAxbDIuNzUtMi45NTJ2LTYyLjk4NGMwLTM0LjY0MS0uMjk4LTYyLjk4NC0uNjYzLTYyLjk4NC0uMzY0IDAtNC4wNzcgMi43OS04LjI1IDYuMi01MC4zNDUgNDEuMTM5LTkyLjkyOCA4Ny43MzgtMTI3Ljc3MyAxMzkuODI0LTE5LjYzOCAyOS4zNTYtNDUuODA0IDc2LjEyMy00MS43NDIgNzQuNjA3IDEuMDYtLjM5NiAzMi42NC0xNi40NjEgNzAuMTc3LTM1Ljd6IiBmaWxsPSIjZjVkYmUwIi8+PHBhdGggZD0iTTM0My43NjQgMTEyMC4yNWMtOS4zMzgtOS4yMTMtMjQuNTgtMjQuNzA3LTMzLjg3LTM0LjQzM0wyOTMgMTA2OC4xMzRWODYxLjA2N0MyOTMgNzQ3LjE4IDI5Mi44MzEgNjU0IDI5Mi42MjUgNjU0Yy0uNTA5IDAtMTIyLjE2NCA2MS42MjMtMjE0LjQ1NiAxMDguNjMxQzM2LjczNyA3ODMuNzM0IDIuMTUxIDgwMSAxLjMxMSA4MDFjLTEuMTM3IDAtMS4zNjUtLjY1LS44OS0yLjU0NC4zNTItMS40IDEuMDUtNS43ODkgMS41NTMtOS43NTQuNTAzLTMuOTY1IDIuNy0xNC4xODMgNC44ODQtMjIuNzA2IDExLjIyNi00My44MjUgMjYuMjQ1LTgzLjQxNSA0OS4xMjYtMTI5LjQ5NiAxNC40ODgtMjkuMTc3IDI2Ljk0Ni01MC45NDIgNDMuNTAzLTc2QzE1NC4wMzQgNDc3Ljk0MiAyMjguMDI1IDQwNi40NjUgMzE0IDM1My4yNzUgMzMyLjA3IDM0Mi4wOTUgMzU5LjMxNCAzMjcgMzYxLjQyIDMyN2MxLjQzIDAgMS41OCAxMC4xMSAxLjU4IDEwNi41MzEgMCA5MC4xNTcuMjE0IDEwNi42MTQgMS4zOTQgMTA3LjA2Ny43NjYuMjk0IDQuNTA2LTEuMDMzIDguMzEtMi45NSAzMS4yLTE1LjcxMSA1NS42ODktNDMuNDAyIDY3LjE3NS03NS45NiA1LjM1NC0xNS4xNzcgNy4zOS0yNy4yODQgNy40MzMtNDQuMTg4LjA2OS0yNy42ODQtNy4xMDYtNTEuODE5LTIyLjE0Ny03NC41LTcuOTI0LTExLjk1LTE2LjM5NC0yMS4xNDMtODYuNjE5LTk0LjAyLTc0LjQ3My03Ny4yODctODMuMjY4LTg2Ljg4Mi05Mi4yMTctMTAwLjYxMi0xMC44NjYtMTYuNjY5LTE1LjYyNC0zMi41MTMtMTUuNTc4LTUxLjg2OC4wMTctNy4wOTguNjctMTQuOTA2IDEuNTk3LTE5LjExNUMyMzkuMTQgNDYuNTYgMjU5LjM3NCAyMS40NzUgMjg4LjMwOCA4IDMwMS4wNTggMi4wNjQgMzExLjM5NCAwIDMyOC4zNzYgMGMyNC4xMyAwIDQxLjA5IDUuMzIzIDYwLjQwOSAxOC45NTkgMjIuMzE0IDE1Ljc1IDMwLjU3IDI3LjA4MyA4Ni43MTggMTE5LjA0NSA2NC40MzkgMTA1LjU0MSA4NC44IDEzOS43MyA4Ni4wMjIgMTQ0LjQ0LjcyMSAyLjc4IDEuMjM1IDUuMDY5IDEuMTQzIDUuMDg4LS4wOTIuMDE5LS45MzUuNjItMS44NzEgMS4zMzUtMS40ODEgMS4xMy0yLjM4LjY3LTYuODkyLTMuNTMzLTcuMTM3LTYuNjUtMTI3LjYxNS0xMzIuNDU3LTE2NS4wOTQtMTcyLjM5OS0zMy42NTQtMzUuODYzLTM4LjcxNC00MC42MjgtNDcuMzQ4LTQ0LjU4LTE1LjI4Mi02Ljk5Ny0zMy40OTctLjE2Ny00MS4xNTcgMTUuNDMtMi4zMjcgNC43NC0yLjgwMiA2Ljk5NC0yLjc4NSAxMy4yMTUuMDE4IDYuMjgyLjUgOC40NTEgMi45NjYgMTMuMzU4IDIuOTg2IDUuOTQyIDQuMDYyIDcuMDg3IDEzMi44MjQgMTQxLjM0NSAxNi4zOTUgMTcuMDk2IDMyLjgyMyAzNC44NDQgMzYuNTA0IDM5LjQ0IDQ4LjQyMyA2MC40NTMgNTcuNzg3IDE0Mi45MiAyNC4xNTIgMjEyLjcxMS0xMC44MTUgMjIuNDQxLTIzLjQ2OCAzOS43My00Mi4yNTYgNTcuNzQyLTE3LjkxMiAxNy4xNzItMzAuNTI5IDI1LjU0NS02Ni4yMTEgNDMuOTQzLTExLjU1IDUuOTU1LTIxLjMzIDExLjMwNy0yMS43MzUgMTEuODk0LS40MDQuNTg3LS43NDEgMTE3LjczLS43NSAyNjAuMzE3LS4wMTEgMTkyLjAxMy0uMzA4IDI1OS4yNS0xLjE0NSAyNTkuMjUtLjYyMSAwLTguNzctNy41MzctMTguMTA2LTE2Ljc1ek0xMjguMjA3IDY2My4xMTJjNy4zMTEtMy43ODkgNDAuMjkzLTIwLjczNiA3My4yOTMtMzcuNjYgNzguNDUyLTQwLjIzNSA4Ny42Ny00NS4xNCA4OS43MjgtNDcuNzU2IDEuNTk1LTIuMDI3IDEuNzMtNy4wNTIgMS43NS02NS40NDYuMDEyLTM1LjE3NC0uMzY0LTYzLjI1LS44NDctNjMuMjUtLjQ3OCAwLTcuNzkgNS44MDMtMTYuMjUgMTIuODk0LTU0Ljk5MyA0Ni4xMDMtMTAwLjI0NSA5OC45NzctMTM2LjYgMTU5LjYwNkMxMzAuNzU1IDYzNS43MTkgMTEzIDY2OC4wNyAxMTMgNjY5LjM4NmMwIDEuMzQ3IDIuNDQ4LjMzNyAxNS4yMDctNi4yNzR6IiBmaWxsPSIjZjNkNWRhIi8+PHBhdGggZD0iTTMyNy43MDUgMTEwMy43NzFjLTE4LjAzOC0xOC4yOTktMzMuMjI1LTM0LjMxMy0zMy43NS0zNS41ODYtLjU5Ni0xLjQ0NS0uOTU1LTc5Ljc1NS0uOTU1LTIwOC4yNUMyOTMgNzQ2LjY3IDI5Mi43MSA2NTQgMjkyLjM1OCA2NTRjLS43MzUgMC01OC41NjUgMjkuMjU3LTE5NC45NTIgOTguNjNDNDUuMTA0IDc3OS4yMzUgMS43NDMgODAxIDEuMDQ4IDgwMWMtLjgzIDAtMS4wNjEtLjgxMi0uNjczLTIuMzU5LjMyNi0xLjI5NyAxLjA2NC01LjY4NCAxLjY0LTkuNzUgMy43MzQtMjYuMzQgMjIuMDEtODIuMjkgNDAuNDY4LTEyMy44OTFDOTcuMjQzIDU0MS41ODUgMTgyLjk0OCA0NDAuMTE5IDI5NS41IDM2NS40NTVjMjcuODEyLTE4LjQ1IDY0LjM1NS0zOS4yOCA2Ni41NC0zNy45My42MDQuMzczLjk2IDQwLjA4OS45NiAxMDcuMDM0IDAgOTYuMzcyLjE1IDEwNi40NDEgMS41ODEgMTA2LjQ0MSAyLjQ0NyAwIDE1LjAwOS02LjU3NCAyNC40MTktMTIuNzc5IDEwLjMyMS02LjgwNSAyNy41OS0yMy44NjQgMzQuNjg3LTM0LjI2NCAxMC41MDgtMTUuNCAxOC4zMS0zNC4xMTQgMjEuOTY4LTUyLjY4NyAyLjM0Ny0xMS45MjIgMi4zNTYtMzYuNTc3LjAxNi00OC40NTItMy40NDUtMTcuNDktMTAuMjQ3LTM0LjIzNi0xOS45MjYtNDkuMDU4LTguNDQzLTEyLjkzLTEyLjc5My0xNy42NjUtOTEuMTg2LTk5LjI2LTczLjktNzYuOTE4LTc1LjIxNi03OC4zMjktODMuNDg3LTg5LjQ4NC0yMS45NDEtMjkuNTkyLTI2LjMzLTYzLjExOC0xMi41NzYtOTYuMDcgMTIuMDQ5LTI4Ljg2NiA0MC43MjQtNTIuMTM4IDcwLjgtNTcuNDU4IDEwLjQxMi0xLjg0MiAyNy43MTItMS44NjIgMzguNzk0LS4wNDUgMTUuOTM5IDIuNjE0IDMxLjgyOCAxMC4yODMgNDcuNTIgMjIuOTM1IDE4Ljk5NiAxNS4zMTcgMjYuMTEyIDI1LjY0IDkwLjM4NiAxMzEuMTIyIDY3LjA1OCAxMTAuMDUyIDc0LjgzOSAxMjMuMjE1IDc1LjUyIDEyNy43NTcuNzM0IDQuODk1LS4xOTQgNi4yOTctMy40NzUgNS4yNTYtMS4wNjgtLjMzOS0xNi45NDUtMTYuMjMtMzUuMjgzLTM1LjMxNS02NS4yODgtNjcuOTQ0LTEwMy42NDUtMTA4LjE2Ny0xMzEuMzM5LTEzNy43MjZDMzQ3Ljc1NiA2OC44NjcgMzQzLjc2NiA2NS42NzcgMzI5IDY1LjU2Yy02LjI0Ni0uMDUtOC40NDMuNDAzLTEzLjE0MiAyLjcxLTYuMjcgMy4wOC0xMi41MjIgOS4yNzgtMTYuMDIgMTUuODgtMS44NDQgMy40ODItMi4zMDcgNS45NDYtMi4zMiAxMi4zNS0uMDI2IDExLjU3MiAyLjU5MSAxNi4zMTcgMTcuNzg1IDMyLjI1NCA2LjY4NCA3LjAxIDQyLjI4OCA0NC4xNzUgNzkuMTIgODIuNTkgMzYuODMgMzguNDEzIDY5Ljg0MiA3My4yODggNzMuMzYgNzcuNSAzMy4zMDggMzkuODg2IDUwLjI4NyA5NC44NTMgNDUuMTkxIDE0Ni4zLTUuNjkgNTcuNDQ0LTM0LjEzMyAxMDguMTk3LTc5LjU5MyAxNDIuMDIzLTEyLjMxIDkuMTYtMjAuNjQgMTQuMDUyLTQ4LjEyIDI4LjI2NEwzNjMuNSA2MTYuNjg1bC0uMjUyIDI2MC4xNThjLS4yIDIwNy4xLS41MDYgMjYwLjE2MS0xLjUgMjYwLjE3OC0uNjg2LjAxMi0xNi4wMDYtMTQuOTUtMzQuMDQzLTMzLjI1ek0xODMgNjM1LjI0N2M5MS41NTctNDYuOTcgMTA1LjM2Mi01NC4yNTggMTA3Ljc1LTU2Ljg4NGwyLjI1LTIuNDc1di02My40NDRjMC00MC44ODgtLjM1LTYzLjQ0NC0uOTgzLTYzLjQ0NC0xLjQyIDAtMjQuOTU2IDE5LjgzOC00MS44MyAzNS4yNTgtNDIuMDg2IDM4LjQ1OC04My45NDcgOTAuNzEyLTExNC40OTQgMTQyLjkyQzEyNS43MSA2NDQuMjQgMTEzIDY2OC4xMzkgMTEzIDY2OS44NDhjMCAxLjM4NC0zLjk4MiAzLjM1MiA3MC0zNC42MDF6IiBmaWxsPSIjZjBjZGQzIi8+PHBhdGggZD0iTTMyNy41NzUgMTEwMy4zODNsLTMzLjQ5Mi0zMy44ODMtLjA0Mi0yMDcuMTkxYy0uMDI4LTEzOS44MzMtLjM3My0yMDcuMzk2LTEuMDYyLTIwNy44MjItMS4wNC0uNjQzLTYxLjU5OSAyOS43MjctMjA4LjY2OSAxMDQuNjQ1QzM5LjEwNiA3ODIuMTYgMS42MTMgODAxIC45OTMgODAxYy0uNjIgMC0uODgyLS43ODctLjU4My0xLjc1LjMtLjk2MyAxLjAwMy01LjAwNSAxLjU2Mi04Ljk4MkM1LjMwMyA3NjYuNTU3IDIwLjE3NyA3MTguMzYgMzUuNTM5IDY4MS41IDY2Ljc1MyA2MDYuNjAxIDEwOC4zNiA1NDAuMjEyIDE2MC41NyA0ODJjMTQuMzE4LTE1Ljk2NCA0OC41NC00OS42MjQgNjMuNDMtNjIuMzg4IDI3LjUwNS0yMy41OCA1Ni45Ny00NS4zMDggODYtNjMuNDE5IDIwLjAwNi0xMi40ODEgNDguMjQ4LTI4LjM2MyA1MC43ODYtMjguNTYgMS42MDYtLjEyNSAxLjc0NiA2LjYyMSAyLjIxNCAxMDYuODY3LjQ5NyAxMDYuMzA0LjUxMyAxMDYuOTk4IDIuNSAxMDYuNjczIDIuNzIzLS40NDYgMTUuMjktNy4yNSAyMy45MTctMTIuOTUgOS42NTctNi4zOCAyOC45ODgtMjUuODQ4IDM1LjQ3LTM1LjcyMyA5LjkwOC0xNS4wOTMgMTcuMDIyLTMyLjM2NiAyMC43OTgtNTAuNSAyLjQ3MS0xMS44NjQgMi40NTktMzguMjM4LS4wMjMtNTAtNC42MjktMjEuOTM2LTE1LjI1My00NC42MTgtMjguMTA2LTYwLTYuMTgzLTcuNC0yOC4yNDItMzAuNzEzLTc4LjUzOC04My03Ny4xNC04MC4xOTQtODIuNTYtODYuMDktOTEuNTk3LTk5LjYxLTYuNDMtOS42MjItMTAuNTc5LTE4LjQ1OS0xMy42NjQtMjkuMTAxLTEuOTUzLTYuNzQtMi4yNDktMTAuMDEtMi4xOTUtMjQuMjg5LjA1Ni0xNC45NzcuMzEtMTcuMzExIDIuNzU2LTI1LjI4OCA5LjI0Ny0zMC4xNTMgMjkuNjEzLTUyLjQyNSA1OS4xLTY0LjYzMkMzMDIuNzI3IDIuMjI3IDMxNS42MjQuMDM2IDMyOSAuMDM1YzI4LjY5LS4wMDEgNTEuNTUgOS43OCA3NC4xNzggMzEuNzM3IDE2LjYzNiAxNi4xNDIgMjMuODk5IDI3LjE2OCA5Ni4wOCAxNDUuODU5IDYwLjUwNSA5OS40OSA2MS41NDcgMTAxLjI1NyA2Mi4yNzIgMTA1LjU0Ny44NTkgNS4wODEtLjQ4NiA2LjcxOS0zLjk4MSA0Ljg0OC0yLjg3Ni0xLjU0LTEwMS44MDMtMTA0LjM2Mi0xNjIuNjUtMTY5LjA1NC00OC4zMzMtNTEuMzg3LTUwLjk0Mi01My40ODgtNjYuMzk5LTUzLjQ1Mi05Ljk3Ni4wMjMtMTUuODE0IDIuNzYtMjMuMjU4IDEwLjkwNS02LjQ0NyA3LjA1NS04LjY3NSAxMy4yOTgtOC4wMTUgMjIuNDU5LjY3NSA5LjM1MyA0LjA3NyAxNS4zNTMgMTUuNTU1IDI3LjQyNiA1LjMyOCA1LjYwNSA0MS4zNTQgNDMuMjE5IDgwLjA1OCA4My41ODcgMzguNzAzIDQwLjM2OSA3My4wOTcgNzYuODE5IDc2LjQzIDgxIDkuNTM0IDExLjk1OSAxNy40MjMgMjQuNTE2IDI0LjI1MyAzOC42MDMgNDEuNzkxIDg2LjE5NyAxNi42NSAxOTAuMDU1LTU5LjgzIDI0Ny4xNTYtMTIuODgzIDkuNjItMTkuNDQxIDEzLjUwMi00Ny4wNyAyNy44NjdMMzYzLjUgNjE2LjU0NyAzNjMgODc2LjE5Yy0uMjc1IDE0Mi44MDQtLjgyMiAyNTkuOTY2LTEuMjE2IDI2MC4zNi0uMzk0LjM5NC0xNS43ODgtMTQuNTMxLTM0LjIwOS0zMy4xNjd6TTE4Ny41IDYzMy4wMDVjOTUuNzM2LTQ5LjA3OCAxMDEuNTMyLTUyLjE2OCAxMDMuOTUxLTU1LjQwNyAyLjAwNi0yLjY4NiAyLjA1NS00LjA0NiAyLjM0OC02NS4zMi4xNzYtMzYuNjc2LS4wNzctNjIuOTU2LS42MS02My40ODktMS44NzgtMS44NzgtMzQuNTE0IDI2LjM4OC02MC4yMDcgNTIuMTQ2LTM3LjI5OCAzNy4zOTItNjcuMDggNzUuNjUzLTk1LjAzIDEyMi4wOS0xMy4zMSAyMi4xMTEtMjYuODMgNDguNTItMjQuMzcgNDcuNjA0IDEuMDU1LS4zOTMgMzQuMzE4LTE3LjMyNCA3My45MTgtMzcuNjI0eiIgZmlsbD0iI2VlYzNjYiIvPjxwYXRoIGQ9Ik0zNTUuNzQzIDExMzEuODA4Yy0zLjAxMi0yLjkyLTE4LjEzNi0xOC4xNzgtMzMuNjEtMzMuOTFsLTI4LjEzMy0yOC42di0yMDcuNjVDMjk0IDY3Ny4xOTMgMjkzLjgzMSA2NTQgMjkyLjQ5MSA2NTQgMjkxLjA4IDY1NCAyMDcuOTg0IDY5NS44NTMgODkgNzU2LjQ5MyAxOS4zNjQgNzkxLjk4My44OTkgODAxLjI0LjU1NSA4MDAuODRjLS42NzctLjc5IDEuOTgzLTE0LjU4MyA2LjE0LTMxLjg0IDE2LjI2OC02Ny41NCA1MS40MzUtMTQ1Ljc0NSA5NC42NTgtMjEwLjUgNTUuMjYyLTgyLjc5MyAxMzAuMTE5LTE1NC4zNiAyMTYuNzg1LTIwNy4yNTdDMzM1LjE1IDM0MC44NiAzNTguOTIzIDMyOCAzNjEuMTA4IDMyOGMxLjg0NCAwIDEuODkyIDIuNjc5IDEuODkyIDEwNi40NDEgMCA3MC45NzcuMzM4IDEwNi42NSAxLjAxNiAxMDcuMDY5LjU1OC4zNDUgNS4zMzgtMS42NDggMTAuNjIyLTQuNDMgNDUuNDUyLTIzLjkyOCA3My4zMjctNjkuNDM2IDczLjM1Ni0xMTkuNzU4LjAxOC0zMS4yMjUtMTAuMTQtNTkuOTA0LTI5Ljk5NS04NC42ODMtNi45NjItOC42ODktMTUuMDg0LTE3LjMxMy03Ni40MTMtODEuMTM5LTc4LjM4NC04MS41NzYtODAuMzIzLTgzLjY0Ni04OC43Ni05NC43MjgtNy45MDktMTAuMzktMTUtMjMuOTU4LTE4LjQzNC0zNS4yNzItMi40NS04LjA3My0yLjczOC0xMC41OTYtMi44LTI0LjUtLjA4NC0xOC42NTcgMS43Ni0yNi45ODkgOS40MDgtNDIuNWE5OC4yMjggOTguMjI4IDAgMCAxIDQyLjcyMi00My42OUMyOTguNzMgMi45OSAzMTEuMzItLjAwMyAzMjkuMTkyLjAwM2MzNS42NzkuMDEyIDY2LjE4IDE3LjQ2NCA5MS43NTQgNTIuNDk3IDEwLjY4MSAxNC42MzIgNTAuNjMgNzkuMzA1IDEyNi4zNCAyMDQuNTI4IDEzLjk5IDIzLjE0IDE2Ljk2OCAzMC4xNyAxMy4zNjkgMzEuNTUxLTIuOTUgMS4xMzIgMy40MzIgNy41NDMtOTYuMjEyLTk2LjY0Ny0yOC42My0yOS45MzgtNjEuNzY1LTY0Ljc4Mi03My42MzItNzcuNDMyQzM0OC4wNDggNjguOTE1IDM0My44MiA2NS41NjYgMzI5IDY1LjUyNGMtMTAuMDUyLS4wMjgtMTUuMzY0IDIuMDkzLTIyLjQyMiA4Ljk1Mi02LjA4MyA1LjkxMi04Ljc3NSAxMS41OTYtOS4zNjEgMTkuNzYxLS41NjkgNy45MjEuODYgMTMuODM3IDQuNzY3IDE5LjczOSAxLjUzNSAyLjMxOSAyNS42OCAyOC4wOTYgNTMuNjU0IDU3LjI4MiAyNy45NzQgMjkuMTg2IDYzLjQxMiA2Ni4xNTUgNzguNzUxIDgyLjE1MyAxNS4zNCAxNiAzMC41NSAzMi4zNDMgMzMuOCAzNi4zMjEgMjAuMzY4IDI0LjkyMyAzNC40NjkgNTQuNjc4IDQxLjM1NyA4Ny4yNjggMi4xOTEgMTAuMzY4IDIuNzMyIDE2LjAzOCAzLjE3MiAzMy4yNDUuMzQgMTMuMzAzLjEgMjQuMjQ0LS42NjggMzAuNS01LjQ4NSA0NC42NjctMjUuMzg0IDg1LjU3NS01Ny4wNDUgMTE3LjI3My0xOC4yMTggMTguMjQtMzIuMjUzIDI3LjYtNzQuMDA1IDQ5LjM2MWwtMTcuNSA5LjEyMS0uNSAyNTkuNjY3Yy0uMjc1IDE0Mi44MTYtLjc4OSAyNTkuOTU1LTEuMTQxIDI2MC4zMDgtLjM1My4zNTItMy4xMDUtMS43NDgtNi4xMTctNC42Njd6TTE3NS43NjcgNjM5LjMyNkMyNjcuNTY5IDU5Mi4yMjQgMjg2LjE0MyA1ODIuNDUgMjkwIDU3OS4yMTJsMy41LTIuOTM4LjI3Mi02My4zMTVjLjE1My0zNS42MjQtLjExMy02My43LS42MS02NC4xOTYtMS4wMTctMS4wMTgtMTAuODUyIDYuNTk0LTI4LjUgMjIuMDU4LTUwLjE5NiA0My45ODMtOTIuNTYxIDk0Ljc4Ni0xMjYuOTA0IDE1Mi4xNzlDMTMwLjEyNSA2MzUuNzU1IDExMiA2NjkuMDQyIDExMiA2NzAuMzAzYzAgLjM4My40NTguNjk3IDEuMDE3LjY5N3MyOC43OTctMTQuMjUzIDYyLjc1LTMxLjY3NHoiIGZpbGw9IiNlY2JiYzQiLz48cGF0aCBkPSJNMzI3LjY1NCAxMTAyLjkyTDI5NCAxMDY4LjcyVjg2MS41MjhjMC0xMTMuOTU3LS4zLTIwNy40OTMtLjY2NS0yMDcuODU5LS42ODgtLjY4Ny02Mi40MTMgMzAuMzE0LTIwOC4xNjcgMTA0LjU1QzM4Ljc4NiA3ODEuODQuNjc4IDgwMS4wMS40ODMgODAwLjgxNmMtLjcxNC0uNzEzIDUuNTUyLTI5Ljc0NiA5LjU2My00NC4zMTYgMjQuODI4LTkwLjE2NyA3My40NDctMTgyLjQyNCAxMzQuOTEtMjU2IDQxLjY5OS00OS45MTUgOTQuNTE4LTk3LjI5MSAxNDguNTQ0LTEzMy4yMzcgMjcuODY2LTE4LjU0IDY1LjI3Mi0zOS45NDggNjcuOTg0LTM4LjkwOCAxLjM0Mi41MTUgMS41MTYgMTIuODM5IDEuNTE2IDEwNy4xMTQgMCA4NS40MDMuMjUyIDEwNi41MzEgMS4yNjkgMTA2LjUzMSAyLjA0NCAwIDE1LjY1OC03LjEzMyAyMy4yMzktMTIuMTc2IDMxLjQ2Ny0yMC45MzIgNTIuMzg2LTUzLjAxNiA1OC45Mi05MC4zNjkgMi4wMjYtMTEuNTg2IDIuMDMtMzMuMjcuMDA4LTQ0Ljk1NS0yLjEyMi0xMi4yNjYtNy41MDItMjcuOTY2LTEzLjUzOS0zOS41MDktMTAuMjE1LTE5LjUzNC0xNC40NTgtMjQuMjk2LTEwNy4zNDYtMTIwLjQ5MS02Ni4xMTQtNjguNDY3LTc2LjY4NC04MC42MjUtODUuMDE1LTk3Ljc4Ny02Ljc4LTEzLjk3LTguOTg4LTI0LjIxMy04Ljg4My00MS4yMTMuMTAzLTE2LjcxIDEuOTk0LTI1LjA4OSA4LjkwMy0zOS40NDQgNS45MDctMTIuMjczIDExLjM3Ny0xOS44MjIgMjEuMDczLTI5LjA4MkMyODAuMjU0IDkuMTg2IDMwMy4xNDMuMDEyIDMyOC45MTkuMDA0YzI3LjI1OS0uMDEgNTEuNzg3IDEwLjQyMyA3My45MSAzMS40MzkgMTQuNzAxIDEzLjk2NCAyNS41NjUgMzAuNDQyIDkxLjY4MyAxMzkuMDU3IDY4LjA0NCAxMTEuNzggNjkuMjM1IDExMy44NjUgNjcuMDI4IDExNy40MzUtMS4xMTIgMS43OTktMi40MDcgMS4yMjgtNy4yMjMtMy4xODUtNi4zMjUtNS43OTYtMTI4Ljc1MS0xMzMuNjItMTY2LjE4OC0xNzMuNTE0LTMyLjI5LTM0LjQxLTM5LjU1My00MS4xMTgtNDcuOTE3LTQ0LjI1NC0xNi4yNC02LjA4OS0zMy40NTEgMS40Mi00MS4wMjUgMTcuODk4LTUuMyAxMS41MzQtMi43NDQgMjMuNzc4IDcuMzQ1IDM1LjE3MyAyLjY1MiAyLjk5NiAzOC44OTUgNDAuOTk3IDgwLjUzOSA4NC40NDdzNzcuOTU4IDgxLjcgODAuNjk4IDg1YzE4LjUwMSAyMi4yODUgMzMuMzY0IDUyLjQ5NiA0MC4yNzQgODEuODY0IDkuMTY0IDM4Ljk0MyA1LjcwNiA4Mi44OTUtOS40NzUgMTIwLjQ0MS0xMC41NDQgMjYuMDc3LTIzLjE3NiA0NC45NTctNDMuOTk1IDY1Ljc1Ni0yMC4xMzggMjAuMTE5LTMxLjg1NCAyOC4wOTEtNzAuMzI2IDQ3Ljg1M0wzNjMgNjE2LjMyOGwtLjAxNSAyNTkuMDg2Yy0uMDA4IDE0Mi40OTctLjM5IDI1OS42NzUtLjg0NiAyNjAuMzk1LS41OTIuOTM0LTEwLjQ3NC04LjQ5LTM0LjQ4NS0zMi44OXpNMjI2IDYxMy43NmM1OS43NzUtMzAuNzkgNjQuMjkyLTMzLjI5MyA2Ni4zMzQtMzYuNzUgMS41MDctMi41NSAxLjY2Ni04LjgzIDEuNjY2LTY1LjkxNSAwLTUwLjEyMi0uMjYtNjMuMDk2LTEuMjYyLTYzLjA5Ni0uNjk0IDAtOC40NTYgNi4wMjItMTcuMjUgMTMuMzgyLTU2LjEzOCA0Ni45OS0xMDIgMTAwLjkzNy0xMzkuMzkzIDE2My45NjgtOS4yNSAxNS41OTMtMjQuMDk1IDQzLjY2NS0yNC4wOTUgNDUuNTY0IDAgMS4yMzYgMjQuMTkzLTEwLjg5MyAxMTQtNTcuMTUzeiIgZmlsbD0iI2U3YThiNCIvPjxwYXRoIGQ9Ik0zMjcuNzUgMTEwMi43MTlsLTMzLjc1LTM0LjU1Vjg2MC41ODRDMjk0IDcyMC41NjggMjkzLjY2OSA2NTMgMjkyLjk4MyA2NTNjLTEuMDMgMC04Ni4wNCA0Mi45NDYtMjE3LjQ1NyAxMDkuODU1LTM5LjU4NiAyMC4xNTUtNzIuNjE2IDM2LjgwMy03My40IDM2Ljk5Ny0xLjg5My40NjgtMS4xNy00LjcyMiAzLjQwMy0yNC40MDhDMTkuNTQgNzE1LjExOCA0OC4zNTQgNjQ2LjAwNSA4NC41MTQgNTg1Ljk4YzYwLjM4OS0xMDAuMjQgMTQ2LjUxNS0xODQuMzE0IDI0OS4zNC0yNDMuMzk4QzM0Ni40ODkgMzM1LjMyNCAzNjAuMzYgMzI4IDM2MS40NzYgMzI4Yy4yODkgMCAuNTI1IDQ3LjQzOC41MjUgMTA1LjQxOCAwIDU3Ljk4LjI3MyAxMDYuMTMuNjA3IDEwNyAuODg5IDIuMzE3IDIuNjM2IDEuOTg1IDEwLjY2OC0yLjAyNyAzNy41My0xOC43NDQgNjMuOTQzLTUzLjQzNyA3Mi44NjItOTUuNzAzIDMuMDI2LTE0LjMzNyAzLjAyNi0zNy4wMzkgMC01MS4zNzYtMy44NzktMTguMzgxLTkuNzYtMzIuNzI5LTE5LjU5OS00Ny44MTItOC41NzEtMTMuMTQtMTEuNzI1LTE2LjU3NS04OS41MzctOTcuNS04Ni41NzQtOTAuMDM3LTg3LjM2LTkwLjkzNC05Ni40OS0xMTAuMjA5LTYuNDQtMTMuNTkzLTguODEyLTI0LjM4Mi04Ljc1LTM5Ljc5MS4xMDItMjUuNzg4IDkuNjMzLTQ4LjUyOSAyOC4wNDMtNjYuOTE1QzI3OC4yNjQgMTAuNjUgMjk5LjM5IDEuMzIyIDMyNSAuMzAyYzI1LjY0Mi0xLjAyMiA0OC4yMSA3LjAxNiA3MC43NzggMjUuMjEgMTguMjIzIDE0LjY5MSAyNS4zMTggMjUuMDUzIDkxLjQgMTMzLjQ4OCA1OC4wNTUgOTUuMjYyIDczLjIwMSAxMjAuNjU4IDc0LjEyMiAxMjQuMjg2IDIuOTI3IDExLjUyNi0xLjczNSA3LjI1Mi03MC45MjctNjUuMDMyQzQwNS41NTYgMTI5LjY0OCA0MTAuNzg0IDEzNS4xMzcgMzg2LjMxIDEwOWMtMjkuNzEyLTMxLjczLTM1LjcxMS0zNy4zNTYtNDMuOTQyLTQxLjIxNS0xMy4zOS02LjI3OC0yNi41ODMtMy42NzYtMzYuODEyIDcuMjYtNi43MzEgNy4xOTYtOS4wMTQgMTIuNzYtOS4wMSAyMS45NTUuMDA1IDEwLjk0MSAyLjk0NCAxNi4zMjcgMTYuODMyIDMwLjg1NSA2LjEyMiA2LjQwNSA0MS43MyA0My41NTcgNzkuMTI3IDgyLjU2IDM3LjM5OCAzOS4wMDMgNzAuODUyIDc0LjMyOCA3NC4zNDMgNzguNSAzMS4wMjMgMzcuMDc2IDQ3LjcxNiA4Ni4xIDQ1LjgyNSAxMzQuNTg1LTIuMDk0IDUzLjY5NC0yMy44NTcgMTAyLjE3Ny02Mi4wMjEgMTM4LjE2NS0xNi43MTUgMTUuNzYxLTMxLjg3MiAyNS42NDUtNjcuMTUxIDQzLjc4Ni0xMC40NSA1LjM3My0xOS40NSAxMC4xOTMtMjAgMTAuNzEtLjY2LjYxOS0xLjE3IDg5LjU3Ny0xLjUgMjYxLjAyNGwtLjUgMjYwLjA4NHpNMTc2Ljc4MiA2MzkuMzE0Yzk3Ljg5Ni01MC4yMiAxMTAuNDY3LTU2Ljg0NCAxMTMuOTY4LTYwLjA1M2wzLjI1LTIuOTc4VjUxMi4xNGMwLTU1LjQ0My0uMTk3LTY0LjE0MS0xLjQ1NC02NC4xNDEtMS45ODggMC0yMy42OTggMTguMDk2LTQyLjkxIDM1Ljc2Ny01Mi43NzIgNDguNTQtMTAxLjQ2NyAxMTMuMzk2LTEzNC43NDQgMTc5LjQ2LTQuMjY0IDguNDY4LTQuMzY0IDguNzczLTIuODYgOC43NzMuNTY3IDAgMjkuNzA1LTE0LjcwOSA2NC43NS0zMi42ODZ6IiBmaWxsPSIjZTI5N2E0Ii8+PHBhdGggZD0iTTMyOC4yNSAxMTAyLjk4NUwyOTUgMTA2OS4xOTFWODYxLjU2NGMwLTE4MS44NzctLjE4My0yMDcuNjk3LTEuNDcyLTIwOC4xOTItMS40ODYtLjU3LTU0LjAwNCAyNS43MjgtMjA4LjM3IDEwNC4zMzZDMzkuMzE5IDc4MS4wNSAxLjU3IDc5OS45MDQgMS4yNyA3OTkuNjA1Yy0xLjMwNy0xLjMwNyA3LjQ0Ny0zOC4yNzQgMTQuMjMzLTYwLjEwNSAyNy40NS04OC4zMDUgNzUuMjAzLTE3NC45NDQgMTM1LjAzOC0yNDUgMTUuOTk5LTE4LjczMSA1Ni40LTU5LjE5IDc0Ljk1OC03NS4wNjUgMjcuNzk5LTIzLjc4IDU2LjA1OC00NC41NjQgODUuNS02Mi44ODcgMjAuNjE5LTEyLjgzMiA0OS4wMDgtMjguNjYgNTAuMTQ1LTI3Ljk1OS40Ny4yOTEuODU1IDQ4LjE3Ni44NTUgMTA2LjQxMSAwIDcxLjE5LjMzNiAxMDYuMDkgMS4wMjQgMTA2LjUxNSAxLjg4OCAxLjE2NiA2LjY4My0uNTg2IDE1LjYxMy01LjcwNCAzNS40NC0yMC4zMTMgNTkuMDM1LTUyLjQyIDY3LjQ3Mi05MS44MTEgMS44MTctOC40ODIgMi4yNDktMTMuNjcgMi4yNDktMjcgMC0yNC42ODQtMy43NzQtNDAuMjc4LTE1LjAyNS02Mi4wNzgtOS44NzItMTkuMTI5LTExLjMwNC0yMC43NTgtOTEuMzE3LTEwMy45MjItODEuMTg2LTg0LjM4My04Ny4wNjQtOTAuODM0LTk2LjEyLTEwNS40OTEtMTAuNDI3LTE2Ljg3OC0xNC40NDUtMzIuNS0xMy42MTItNTIuOTI4LjYyNC0xNS4zMTggMi4zMzgtMjIuNjc3IDguMi0zNS4yMDQgOC4zMTUtMTcuNzcgMTkuNDUyLTMwLjgxNyAzNC45LTQwLjg4NyA0MC42NTItMjYuNDk4IDg5LjU0Ny0yMC42MTUgMTI2Ljc1MyAxNS4yNTEgMTAuMTU2IDkuNzkgMTkuNTY4IDIxLjkgMzAuODY2IDM5LjcxMkM0NTYuMjM2IDEwOC4wODIgNTU3LjI4NSAyNzQuMjQgNTYwLjEzNSAyODAuNWM0LjQzIDkuNzMuNDY4IDEwLjA2LTkuMDQ2Ljc1LTUuOTQtNS44MTItNDkuMTk2LTUwLjkyNC0xMjAuNTc4LTEyNS43NS0xMC40OTQtMTEtMjguNTc3LTMwLjEyNS00MC4xODQtNDIuNS00Mi4wNDUtNDQuODI1LTQ2LjU0LTQ4LjM3Ni02MS4zMjctNDguNDU4LTkuMDY4LS4wNS0xNi41MzggMi45OTUtMjIuODY0IDkuMzIyLTEyLjQxOCAxMi40MTgtMTMuMjkxIDMwLjA2My0yLjE3MiA0My44ODggMi4xIDIuNjExIDIyLjE3OCAyMy44NzMgNDQuNjE3IDQ3LjI0OCAyMi40NCAyMy4zNzUgNTcuMjE4IDU5LjYgNzcuMjg2IDgwLjVzMzkuMTgyIDQxLjM3NSA0Mi40NzYgNDUuNWMyMi40NTUgMjguMTIxIDM2Ljg0OCA2MC44NyA0Mi4zNDQgOTYuMzQ2IDIuNjAzIDE2LjgwMiAyLjMyIDQ1LjIzNC0uNjIgNjIuMTU0LTEwLjA0IDU3LjgwMS00Mi44IDEwNi40MjUtOTIuNDE2IDEzNy4xNzItNS4wMzMgMy4xMi0xOC4zNzYgMTAuMzkyLTI5LjY1MSAxNi4xNjMtMTEuMjc1IDUuNzctMjEuNzM3IDExLjM0OC0yMy4yNDggMTIuMzk1bC0yLjc0OCAxLjkwMy0uMjUyIDI1OS44MjQtLjI1MiAyNTkuODIyek0xODQuMzY4IDYzNS42NTdjODkuNDE1LTQ1Ljg0NyAxMDMuNjE3LTUzLjMzOCAxMDYuNTc2LTU2LjIxNCAxLjc3Mi0xLjcyMyAyLjY0MS0zLjk2NCAzLjE2NS04LjE2Ljg3NS03LjAwNCAxLjExMy0xMTguODUxLjI2LTEyMi4wMzMtLjMzLTEuMjM4LS45ODItMi4yNS0xLjQ0Ny0yLjI1LS40NjQgMC02LjE1IDQuMzQzLTEyLjYzMyA5LjY1MUMyMjAuNTM4IDUwNS41NyAxNjkuOTggNTY1LjI5IDEzMS41OSA2MzIuMyAxMjIuNjUgNjQ3LjkwOSAxMTEgNjcwLjE0MiAxMTEgNjcxLjZjMCAxLjUgNy43LTIuMjcxIDczLjM2OC0zNS45NDN6IiBmaWxsPSIjZTA4ZTlkIi8+PHBhdGggZD0iTTMyOC41IDExMDMuMjJsLTMzLTMzLjI4Mi0uNS0yMDguMjA1Yy0uNDUtMTg3LjI2NS0uNjU2LTIwOC4yMzYtMi4wNTUtMjA4LjUwNS0xLjUwOC0uMjktNjEuNDk0IDI5Ljg0LTIxNC40NDUgMTA3LjcxNS00MC43IDIwLjcyMi03NC43ODcgMzcuOTczLTc1Ljc1IDM4LjMzNS0yLjI2Ljg1MS0yLjIzNi0uMDk4LjI5LTExLjUzOUMyMi4xOTUgNzAwLjk3NSA2Mi44ODcgNjExLjk0NSAxMTguMzI4IDUzNS41YzQ1LjQ5LTYyLjcyMiAxMDcuNzMyLTEyMi4zOSAxNzMuNzItMTY2LjUzIDI0LjI3Ny0xNi4yNCA2NC45NC0zOS45NyA2OC40OS0zOS45NyAxLjI3NCAwIDEuNDYyIDEzLjY5NyAxLjQ2MiAxMDYuMzkzIDAgOTAuNzQ1LjIwOCAxMDYuNDczIDEuNDEzIDEwNi45MzUgMS44MDUuNjkzIDEzLjYtNC45NDkgMjIuODkzLTEwLjk0OSA0MC43NDgtMjYuMzEgNjQuNTQzLTcyLjA1NiA2Mi4zNTQtMTE5Ljg3OS0xLjIzOS0yNy4wNTYtOS40ODgtNTEuMDg3LTI0Ljk0Ny03Mi42NzYtNy4yNjYtMTAuMTQ1LTE3LjcxMy0yMS41MDQtNjQuNjMtNzAuMjctMTkuMDItMTkuNzY5LTQxLjEwOC00Mi43MzQtNDkuMDgzLTUxLjAzMy00OS43NDQtNTEuNzY0LTYxLjEyNy02NS4wMzktNjguMTk0LTc5LjUyMS03LjgzNS0xNi4wNTktMTAuMzQ1LTI4LjM1LTkuNDk0LTQ2LjUgMS4xMS0yMy42OCA5Ljc2My00My40OTMgMjYuNTc5LTYwLjg1NyA5LjUyNy05LjgzNyAxNy4zMTYtMTUuNDUxIDI5LjI1Ny0yMS4wODdDMzAzLjMwNSAyLjQwMiAzMTEuODEuNTY0IDMyOS41LjYyYzEzLjMyOC4wNDIgMTYuMDAzLjM0OCAyNCAyLjc0NyAxOC40OSA1LjU0OSAzMy45ODggMTQuNTQxIDQ4LjEzIDI3LjkyNyAxNC45OTcgMTQuMTk3IDIzLjAwMSAyNi4wMyA3My44NyAxMDkuMjA2IDQyLjQ3NyA2OS40NTMgODMuNzkyIDEzNy45NTQgODUuMTE4IDE0MS4xMjggMy4wNzQgNy4zNTguMjggOC41MjItNi4yODYgMi42Mi00Ljk2Mi00LjQ2Mi0xMTIuMi0xMTYuNDctMTUzLjgxNy0xNjAuNjYtNTMuMzc0LTU2LjY3Ni01Ni4zNDgtNTkuMTE0LTcyLjAxNS01OS4wNTctOS42NjUuMDM1LTE1LjYxNSAyLjUyNS0yMi41NDMgOS40MzctNy4xMTMgNy4wOTctOS40NjIgMTIuODMtOS40MzMgMjMuMDMyLjAyIDcuMzMyLjQwNyA5LjIzNCAyLjgxNSAxMy44NDUgMy40NjIgNi42My4yOCAzLjIwNiA4Ny41MTQgOTQuMTU1IDM5LjgyOSA0MS41MjUgNzUuNDU5IDc5LjEgNzkuMTc3IDgzLjUgMzIuNjY2IDM4LjY1MiA1MC4xMzMgOTIuNTU5IDQ2LjA0NCAxNDIuMTA0LTQuOTUgNTkuOTkzLTMyLjQzMyAxMTAuMzI3LTc5LjY4IDE0NS45MzUtMTAuNDU3IDcuODgyLTIyLjMwMyAxNC44NDQtNDYuNTU0IDI3LjM2LTExLjkxMiA2LjE0OC0yMi4xNSAxMS43NjgtMjIuNzQ4IDEyLjQ5LS43NzcuOTM2LTEuMTYgNzUuNTM1LTEuMzQgMjYwLjcxMWwtLjI1MiAyNTkuNHpNMTcwLjY4IDY0Mi44MzZjOTkuMzY4LTUwLjk1NiAxMTUuNjc2LTU5LjU0OCAxMTkuODItNjMuMTI0bDQtMy40NTIuMzA2LTYyLjMzOGMuMTY5LTM0LjI4Ni4wNDgtNjMuMzctLjI2OS02NC42My0uMzE2LTEuMjYxLTEuMDYtMi4yOTMtMS42NTMtMi4yOTMtMS40NDMgMC0xOS4zNSAxNC43NTUtMzUuMzg0IDI5LjE1OC01Ni4wMDQgNTAuMzA1LTEwMS4wMSAxMDguMjM3LTEzNy44OTYgMTc3LjQ5OEMxMTIuMDYxIDY2Ny44MiAxMDkuODcyIDY3MyAxMTEuNDMgNjczYy4yMzcgMCAyNi45LTEzLjU3MyA1OS4yNS0zMC4xNjN6IiBmaWxsPSIjZGQ4NTk1Ii8+PHBhdGggZD0iTTMyOC4yNSAxMTAyLjcxOGwtMzMuMjUtMzQuMDlWODYwLjg3NGMwLTEzOC4xOC0uMzM3LTIwNy45NjMtMS4wMDUtMjA4LjM3Ni0uOTA3LS41Ni04NC45ODYgNDEuNzA5LTIzNy40OTUgMTE5LjM5Ni0zMC4yNSAxNS40MS01NS4xNDUgMjcuNjAzLTU1LjMyMiAyNy4wOTctLjUxMy0xLjQ2OSA2LjQ4LTMxLjA0IDExLjQ1NS00OC40MzVDMzcuNzY5IDY2Mi42NjYgODUuOTU4IDU3Mi4yMTUgMTQ1LjU4OSA1MDFjNTAuMDY2LTU5Ljc5MyAxMTAuODQ3LTExMS42MjYgMTc3LjkxMS0xNTEuNzIxQzM0MC40NDEgMzM5LjE1IDM1OS4xMzkgMzI5IDM2MC44NTUgMzI5Yy44NTMgMCAxLjE0NSAyNy4xOSAxLjE0NSAxMDYuNTMxIDAgOTEuNTQuMjAyIDEwNi42MSAxLjQzMiAxMDcuMDgxLjc4OC4zMDMgNS4wNjEtMS4yOCA5LjQ5Ni0zLjUxNSAzOC40NjYtMTkuMzk2IDY0LjMzLTUyLjgzIDczLjU2Ny05NS4wOTcgMi40NjUtMTEuMjc5IDMuMDQ4LTM1LjM3MyAxLjEzOS00Ny4wMTItNC4xOS0yNS41NDEtMTQuOTQtNDguOTg3LTMxLjE3NC02Ny45ODgtNi41Mi03LjYzMS0zMC4yOTgtMzIuNjk4LTc0LjQ2Ny03OC41LTg2Ljg4My05MC4wOTctOTIuMDUtOTUuOTY2LTEwMS4wMjQtMTE0Ljc0LTUuMjY0LTExLjAxMS04LjAxMi0yMi4wMjctOC42NzEtMzQuNzYtLjY2Ni0xMi44NjYuNzEyLTIyLjM3NSA1LjExLTM1LjI2MiA0LjY1NC0xMy42MzQgMTEuMzQtMjQuMzIyIDIyLjA5Mi0zNS4zMTcgMTMuMjMzLTEzLjUzIDI2LjIxNy0yMS4zMDYgNDUuMjE2LTI3LjA3OUMzMTIuNDMzLjk5NyAzMTUuMjYuNjY1IDMyOCAuNjA5YzEyLjcyMi0uMDU2IDE1LjY2NS4yNiAyNCAyLjU3NCAxOC40NTIgNS4xMjQgMzUuMDMgMTQuNDk2IDQ5LjQzNyAyNy45NTFDNDE1LjU0NiA0NC4zMTEgNDI0Ljk4NCA1OC4yODIgNDc0Ljk4IDE0MGMzNS4yNjggNTcuNjQ2IDg0LjQ5MyAxMzkuMjggODUuODA0IDE0Mi4yOTcgMi45MDcgNi42ODcuMjc1IDcuNTUzLTUuOTQgMS45NTMtNS42MDMtNS4wNDgtMTI2Ljg3NC0xMzEuNjkyLTE2NC41NC0xNzEuODMtMzMuMi0zNS4zNzktMzkuMjc3LTQxLjE5Mi00Ny4xMzEtNDUuMDg4LTExLjc5Ni01Ljg1LTI2LjAxNC0zLjc3Ni0zNi4wNjcgNS4yNjMtMTMuODc3IDEyLjQ3Ni0xNC45NiAzMS44MjQtMi41OTEgNDYuMzE0IDIuNDgxIDIuOTA3IDM4Ljg4OCA0MS4xMyA4MC45MDIgODQuOTM4IDQyLjAxNSA0My44MSA3OC45ODIgODIuODAzIDgyLjE0OCA4Ni42NTMgMjIuNTEzIDI3LjM2OSAzNy45MzkgNjIuOTM2IDQyLjk4NSA5OS4xMDYgMi4wMiAxNC40NzYgMS41NDQgNDguMjA0LS44NiA2MC44OTQtOS40NjMgNDkuOTc4LTMzLjUxNyA5MC42Ni03MS44MyAxMjEuNDg2LTEyLjc3NiAxMC4yOC0yMy43MzcgMTYuOTUtNTEuMzYgMzEuMjU0LTEyLjY1IDYuNTUtMjMuMzM2IDEyLjIzNS0yMy43NDYgMTIuNjMxLS40MS4zOTctLjc1MiAxMTcuODEzLS43NTggMjYwLjkyNS0uMDA2IDE0My4xMTItLjEyIDI2MC4xNi0uMjUzIDI2MC4xMDgtLjEzNC0uMDUzLTE1LjIwNS0xNS40MzctMzMuNDkzLTM0LjE4NnpNMTc4LjkwNiA2MzguODVjNzEuMjMtMzYuNTI4IDEwNC41NS01My44MzUgMTA5Ljk1OS01Ny4xMTQgNi4yNi0zLjc5NSA2LjEzNS0yLjM0OCA2LjEzNS03MS4yMzQgMC01NC45MzEtLjE4NS02Mi42MzUtMS41MTMtNjMuMTQ0LTIuNzMxLTEuMDQ4LTM1LjI5MyAyNi43MzMtNTkuMTggNTAuNDktNDYuOTEgNDYuNjU4LTg1LjE0OCA5OC43ODctMTE2LjQzNSAxNTguNzM2LTYuODk4IDEzLjIxOC04LjA3NyAxNi40MTctNi4wNSAxNi40MTcuMjcgMCAzMC40NTctMTUuMzY4IDY3LjA4NC0zNC4xNXoiIGZpbGw9IiNkOTc1ODciLz48cGF0aCBkPSJNMzI3LjE2IDExMDEuMTAzTDI5NSAxMDY4LjE0N1Y4NjAuMDczQzI5NSA2ODMuOTk2IDI5NC43ODggNjUyIDI5My42MjIgNjUyYy0xLjMxNSAwLTU4LjYzNSAyOC44NTUtMTk0LjEyMiA5Ny43Mi0zNC4xIDE3LjMzMi03MC4yNzYgMzUuNzk1LTgwLjM5MiA0MS4wMjktMTYuNjU0IDguNjE2LTE4LjM0NCA5LjI5LTE3Ljg4NSA3LjEzM0MxNy45NjggNzE5LjE2NSA0Ny42NDIgNjQ2LjI2OCA5MS42NyA1NzUuNjljNTAuMzE5LTgwLjY2MyAxMjAuMzM3LTE1Mi41ODMgMjAxLjUwMS0yMDYuOTc2IDI0LjkzOC0xNi43MTMgNjUuOTIxLTQwLjM5NCA2Ny44NDYtMzkuMjA0LjYzNC4zOTEuOTgzIDM4LjI0Ni45ODMgMTA2LjU4IDAgOTguMTg3LjEyMyAxMDYuMDE5IDEuNjc1IDEwNi42MTQgMi4wNC43ODMgMTQuNjUzLTUuNTM3IDI1Ljc5MS0xMi45MjMgMTAuMjc5LTYuODE2IDI0Ljk1OC0yMC44NyAzMy4xMzgtMzEuNzI1IDExLjc2NC0xNS42MTMgMjEuMzczLTM4LjA5NiAyNC43OC01Ny45ODMgMi4xMDUtMTIuMjggMi4xMDUtMzMuODY3IDAtNDYuMTQ4LTMuNDQ3LTIwLjEyMS0xMi4zNS00MC43NDMtMjQuNjc2LTU3LjE2My04LjE1NC0xMC44NjMtMTcuNjk3LTIxLjA4OS04NC43MDItOTAuNzYzLTU4LjQ1MS02MC43NzktNjcuMDMtNjkuODI0LTc2LjY0NC04MC44MTctMTQuNTA0LTE2LjU4LTIyLjc3LTMxLjUzNC0yNy4wNTUtNDguOTQ2LTIuNTI3LTEwLjI2Ny0yLjI3Ny0zMC4zMDUuNTItNDEuNjE0IDYuODM3LTI3LjY0MiAyNS42MDMtNTAuODMgNTEuNjczLTYzLjg0NyA2LjMzLTMuMTYgOS43OTctNC40MiAyNC41LTguOTA0IDIuOTE0LS44ODggOS4yNTgtMS4zNTIgMTgtMS4zMTYgMTYuNDU0LjA2OSAyNi41MjYgMi42MDIgNDMuNSAxMC45NDEgMTguNTk1IDkuMTM1IDMyLjc3MyAyMS41MTMgNDYuOTkgNDEuMDIyQzQzMC4wNjMgNjcuMDI1IDQ1My41NjIgMTA0LjkzIDUyNS44MDcgMjI0IDU1NC42OTggMjcxLjYyIDU2MiAyODQuMzEzIDU2MiAyODYuOTE2YzAgMi44NDMtNS4wMjctLjcyMi0xNC41MjQtMTAuMjk5LTE2Ljg3NC0xNy4wMTctMTIxLjQ0NS0xMjYuNDE5LTE1My4wNzgtMTYwLjE1LTMzLjYxLTM1Ljg0LTQzLjQ3Ny00NS40My01MC41NjEtNDkuMTQxLTQuNzQ1LTIuNDg2LTYuMzktMi43OTgtMTQuODM3LTIuODExLTExLjUzLS4wMTgtMTYuMzk1IDIuMDM4LTI0LjA5OSAxMC4xODMtNi44MTIgNy4yMDMtOS4yOCAxMi45ODItOS4zMTEgMjEuODAyLS4wMzggMTAuNzQxIDMuNjYyIDE3LjY5NCAxNi42MDUgMzEuMjAzIDUuNjg5IDUuOTM4IDQwLjc2IDQyLjUyMiA3Ny45MzUgODEuMjk3czcwLjI0MiA3My41NjkgNzMuNDgxIDc3LjMyYzIzLjUwNyAyNy4yMTkgMzkuMzIxIDYwLjQ0OCA0NS41MzUgOTUuNjggMi42MDggMTQuNzg2IDMuNDk4IDQwLjEzIDEuOTM1IDU1LjEwMi00Ljk4NCA0Ny43NDctMjcuNTE0IDkzLjE5Mi02MS45MzIgMTI0LjkyMy0xNy4yMjkgMTUuODgzLTI4LjkyIDIzLjQ5LTY0LjUwOCA0MS45NzVMMzYyLjUgNjE1LjVsLS41IDI1OC45MTdjLS4zNTggMTg1LjQzOC0uODEgMjU5LjAyLTEuNTkgMjU5LjI4LS41OTguMi0xNS41Ni0xNC40NjgtMzMuMjUtMzIuNTk0ek0xMjcuMjU2IDY2NS42MTFjNy44MzUtNC4wNjQgNDEuMjQ1LTIxLjIzNiA3NC4yNDUtMzguMTYgNzcuMjEyLTM5LjU5OCA4Ny40NzUtNDUuMDQ0IDkwLjUtNDguMDNsMi41LTIuNDY2di02NC43MTRjMC01OS40NzgtLjEzNC02NC43NC0xLjY1OS02NS4wMzMtLjk2Mi0uMTg1LTcuODg5IDQuODgtMTYuNSAxMi4wNjYtNTYuMzk2IDQ3LjA2My0xMDEuNDcgOTkuNjUtMTM5LjA3IDE2Mi4yNS05Ljk1NyAxNi41OC0yNy4yNzEgNDguNTMtMjcuMjcxIDUwLjMyNyAwIDIuMjE4IDMuMTM0IDEuMDg1IDE3LjI1NS02LjI0eiIgZmlsbD0iI2Q1NjY3YSIvPjxwYXRoIGQ9Ik0zMjcuNzUgMTEwMS4yMzVMMjk1IDEwNjguNDNWODYwLjIxNUMyOTUgNjY3LjgwMyAyOTQuODc1IDY1MiAyOTMuMzU4IDY1MmMtLjkwMyAwLTI0Ljg2NSAxMS43NjItNTMuMjUgMjYuMTM3QzE0NC4wMDEgNzI2LjgxIDcuNTE4IDc5Ni4yMjUgNC4xMjYgNzk4LjE1N0wuNzUyIDgwMC4wOGwuNTQzLTIuMjljLjI5OC0xLjI1OSAxLjkwMS04LjE0MiAzLjU2Mi0xNS4yOTZDMjUuNTk0IDY5My4xNyA2Ny44MjcgNjAzLjc0NiAxMjUuNDQgNTI3LjE3YzU4LjQxNC03Ny42NDEgMTM5Ljc1OC0xNDcuMzM5IDIyNC44MS0xOTIuNjIzbDEwLjc1LTUuNzI0VjQzNC4zM2MwIDU4LjAyOC4yNzMgMTA2LjIxOC42MDcgMTA3LjA4OC45NjkgMi41MjQgNC4zMzEgMS44NjcgMTIuODI2LTIuNTA3IDM4LjYwNi0xOS44NzkgNjQuOTc1LTU1LjE4NSA3My4xMjUtOTcuOTExIDIuNjMtMTMuNzg3IDIuNDQzLTM2LjE5Ny0uNDEzLTQ5LjY4OC00LjI2OS0yMC4xNTctMTIuNzc3LTM5LjQ4NS0yNC4wMzktNTQuNjA0LTcuMjUtOS43MzQtMTguNTIzLTIxLjgzLTc3LjU0NS04My4yMDgtODEuMzU5LTg0LjYwNS04Ny43NS05MS41MTctOTYuMzc1LTEwNC4yMzMtMjUuNjQtMzcuNzk4LTIxLjMyMS04NS44NyAxMC42NTYtMTE4LjYwN0MyNzIuNDI4IDE3Ljc3NCAyODkuNDg0IDcuNjg2IDMwNSAzLjk0OWMzLjAyNS0uNzI5IDYuMDMyLTEuNzIgNi42ODItMi4yMDNDMzEzLjUxNi4zODQgMzMzLjg1Ni0uMzA1IDM0MCAuNzg3YzIzLjI0NSA0LjEzMyA0NC40MjQgMTQuOTM1IDYxLjU4NCAzMS40MSAxNi45NzIgMTYuMjkyIDIzLjMxOCAyNi4wOTIgMTE5LjU3NiAxODQuNjIzIDIwLjgxMiAzNC4yNzYgMzcuODQgNjIuNTU4IDM3Ljg0IDYyLjg0OXMuNzM0IDIuMDc1IDEuNjMgMy45NjZjNC4xODMgOC44MTMtMy4xMzcgMy4zOTEtMjEuODQtMTYuMTgtOC45Ni05LjM3NC00MC4zODgtNDIuMjI0LTY5Ljg0LTczLTI5LjQ1NC0zMC43NzUtNjMuNzIyLTY2Ljc1NS03Ni4xNTItNzkuOTU1LTI2LjYwOS0yOC4yNTgtNDEuOTIxLTQzLjM5LTQ2Ljg4LTQ2LjMzMS01LjQzOS0zLjIyNS0xNS4zOTYtNS40Ny0yMC44MDUtNC42OS0xMS4yNDggMS42MjMtMjEuOTc3IDkuNzE4LTI2LjkzNiAyMC4zMjUtMy43MyA3Ljk3OC0zLjc2NCAxOC4zNDYtLjA4MyAyNi4yMSAzLjE4MiA2LjgwMiAyLjMzMyA1Ljg4MiA4NC44ODUgOTEuOTg2IDc3LjQgODAuNzMgODEuMTIgODQuNjggODcuMjM3IDkyLjYzNiAyOC40NiAzNy4wMTUgNDMuMzYgODMuNTMzIDQxLjQzNiAxMjkuMzY0LTIuODAyIDY2LjY5OS0zNS40MTkgMTIzLjczNC05MS42NTIgMTYwLjI2OC00LjY3NSAzLjAzNy0xOS4wNyAxMC45OTctMzEuOTg4IDE3LjY4OC0xMi45MTkgNi42OS0yNC4yOCAxMi44ODItMjUuMjQ4IDEzLjc1OC0xLjY3IDEuNTExLTEuNzczIDE0LjgwNS0yLjAxMiAyNTkuOTZsLS4yNTIgMjU4LjM2N3pNMTc5IDYzOS4zMWMxMDAuNDY2LTUxLjUwMyAxMDkuMTYtNTYuMTIgMTEyLjc1Ny01OS44ODZsMy4yNTgtMy40MS0uMjU4LTY0LjY3M2MtLjE4OC00Ny4zMjUtLjU2My02NC43NzUtMS4zOTctNjUuMDUzLS42MjctLjIxLTYuNjg4IDQuMTY1LTEzLjQ2OCA5LjcyLTY3LjEwNiA1NC45ODYtMTIxLjUzOSAxMjIuMDM3LTE2Mi4wMTggMTk5LjU3Ni04LjA2MiAxNS40NDMtOS4zMzcgMTkuMTg2LTYuMTI0IDE3Ljk2OC45NjMtLjM2NSAzMS4yMjUtMTUuNzc0IDY3LjI1LTM0LjI0MnoiIGZpbGw9IiNkMjViNzAiLz48cGF0aCBkPSJNMzI4LjI1IDExMDEuNzM1TDI5NiAxMDY5LjQzdi0yMDcuMjhjMC0xNDQuNDAzLS4zMjItMjA3Ljg4My0xLjA2Mi0yMDkuMjY2LS45OTgtMS44NjQtNS4wNTkuMDM0LTY2Ljc1IDMxLjIwMi0zNi4xMjkgMTguMjUyLTEwMS4zMzggNTEuMzUtMTQ0LjkxIDczLjU1QzM5LjcwNCA3NzkuODM3IDMuNjMgNzk4IDMuMTEgNzk4cy0xLjE3LjU2My0xLjQ0OCAxLjI1Yy0uMjk5Ljc0Mi0uNTM2LjUzMy0uNTgzLS41MTQtLjA0My0uOTcuMzQ2LTIuNTQ1Ljg2Ni0zLjUuNTItLjk1NSAyLjE0NS03LjM2MSAzLjYxMi0xNC4yMzYgOC45MjEtNDEuODIgMjcuMzYzLTkzLjE3IDUwLjI4LTE0MCA2My4wNjItMTI4Ljg3MiAxNjEuMjQzLTIzMi4wMDMgMjg4LjMwMi0zMDIuODM5IDguMDUxLTQuNDg4IDE1LjEzOS04LjE2MSAxNS43NS04LjE2MS44MDggMCAxLjExMSAyOC45MTcgMS4xMTEgMTA1Ljk2NSAwIDEyMi40NDUtMS4yNjQgMTEwLjM0NSAxMC45MTcgMTA0LjUwOCAzOS4yOC0xOC44MjUgNjYuOTYyLTU1LjA0MyA3NS43NC05OS4wOTkgMi42My0xMy4xOTUgMi4zOS0zNy41NzctLjUwMS01MS4xMDgtNC45MzYtMjMuMDk0LTE2LjAyLTQ1LjQxNi0zMS4xNjgtNjIuNzY2LTYuODgyLTcuODgyLTI5Ljg5NS0zMi4wODctNzYuNTM0LTgwLjUtODIuNTQtODUuNjc4LTg5LjEzNi05My4xNS05Ny40MzctMTEwLjM4OC01Ljg4Mi0xMi4yMTUtOC4xMDctMjEuMjE4LTguNzQtMzUuMzczLS44MzQtMTguNjY3IDEuODktMzEuNzEyIDkuOTY4LTQ3Ljc0IDYuMzc2LTEyLjY0OCAxOS4xLTI3LjEzNyAzMS4wNjMtMzUuMzY3IDcuMDktNC44NzggMjEuNzcxLTExLjY3NCAyOS4zMjgtMTMuNTc1IDMuNzc1LS45NSA3LjU5NS0yLjEwOCA4LjQ5LTIuNTczQzMxNC44OC41NTEgMzMyLjE2Ni0uMTk0IDMzOC41Ljg0N2MyMy42NDcgMy44ODcgNDUuMTMyIDE0LjQ5NiA2Mi41NjIgMzAuODkzIDE1LjMzIDE0LjQyMiAyNS45OTggMzAuNjI3IDk2LjkzNyAxNDcuMjZDNTU3LjUxIDI3Ni44NDEgNTYyIDI4NC40MyA1NjIgMjg3LjE1NmMwIDEuMTQ5LTMuMTMyLS4xOTItNi4wMTgtMi41NzYtMy44Mi0zLjE1NS0xMTcuNTctMTIxLjgxOC0xNjAuNjQzLTE2Ny41OC00Ni41MDEtNDkuNDA0LTUxLjU1OC01My40OC02Ni4zNi01My40OTMtNi40OS0uMDA2LTguNDM3LjQ0NC0xNC4xOTcgMy4yOC03LjM4NyAzLjYzNi0xMy4zMDIgOS41NzUtMTYuOTg1IDE3LjA1LTEuODU1IDMuNzY2LTIuMjk0IDYuMjk4LTIuMjgzIDEzLjE2My4wMTIgNy4zNDMuMzkzIDkuMjIzIDIuNzk3IDEzLjgxIDMuNTUzIDYuNzc5IDEuODgyIDQuOTc0IDgxLjY2NSA4OC4xOSA4Mi40NyA4Ni4wMTggODQuMzg4IDg4LjA2MiA5MS40MTUgOTcuMzk5IDU1LjMyMyA3My41MDcgNTMuNDk5IDE3NS4zNDEtNC40MSAyNDYuMTAxLTcuMDc1IDguNjQ2LTIxLjMyIDIyLjY4NS0yOS45ODEgMjkuNTQ5LTEzLjE4IDEwLjQ0NS0yOS4yNyAxOS45ODYtNTkuNSAzNS4yODMtNy4xNSAzLjYxOC0xMy42NzUgNy4wMzItMTQuNSA3LjU4Ny0xLjMyNS44OS0xLjU1OCAzMS4yOC0yIDI2MC4wNjVsLS41IDI1OS4wNTd6TTE3OC4wNTggNjM5LjkzOGM5NS42ODMtNDkuMDUzIDExMC45NjMtNTcuMTEyIDExMy45Ni02MC4xMSAzLjc4Mi0zLjc4MiAzLjk2Ny03LjE4NyAzLjk3NS03My4zODcuMDA2LTQ2LjA2Mi0uMjUtNTcuNDExLTEuMzMtNTguODg3LS43MzYtMS4wMDYtMS44MzYtMS42NTUtMi40NDUtMS40NDItMy40ODggMS4yMjItMzYuNjUgMzAuMzI5LTU0LjU1NyA0Ny44ODgtMjkuNjg3IDI5LjExLTUwLjQzNiA1My4yNDctNzMuMDY3IDg1LTE4LjIwNSAyNS41NDItMzYuMTczIDU1LjE2NC00OC45NzEgODAuNzMzLTUuMzg4IDEwLjc2NC02LjU3IDE0LjI2Ny00LjgxNSAxNC4yNjcuNDQ0IDAgMzAuNzA2LTE1LjMyOCA2Ny4yNS0zNC4wNjJ6IiBmaWxsPSIjZDA1NTZiIi8+PHBhdGggZD0iTTMyNy41ODYgMTEwMC44MDRMMjk2IDEwNjguNjA4Vjg2MS4zODZjMC0xMTMuOTcyLS4yNzMtMjA3LjkzNC0uNjA3LTIwOC44MDQtLjMzNC0uODctMS4wMjUtMS41ODItMS41MzUtMS41ODItLjg5NCAwLTY3LjU1NyAzMy42NzMtMjE5LjM1OCAxMTAuODA0LTM5LjYgMjAuMTItNzIuMzMgMzcuMDU4LTcyLjczNSAzNy42NC0uNDQuNjMzLS43NC4zOC0uNzUtLjYzNS0uMDA4LS45My4zODMtMS45MzcuODctMi4yMzguNDg2LS4zIDEuMjAyLTIuNjkgMS41OS01LjMwOUM2LjE0NyA3NzMuMjQgMjAuODIxIDcyNC4yOSAzMi40ODMgNjk0LjUgNjcuNTkgNjA0LjgyNCAxMTkuMzY2IDUyNS4wNTYgMTg2IDQ1Ny45ODdjNDIuNTMtNDIuODA2IDg4LjQ2MS03OC43MiAxMzktMTA4LjY4M0MzMzguODc4IDM0MS4wNzYgMzU5LjE1MiAzMzAgMzYwLjMzNCAzMzBjLjM2NiAwIC42NjYgNDcuNjQ1LjY2NiAxMDUuODc4IDAgOTQuMjEyLjE3IDEwNi4wMTggMS41NDMgMTA3LjE1OCAyLjI1OCAxLjg3NCAxOS44MzMtNy4xMjQgMzIuMzg2LTE2LjU4IDYxLjk0LTQ2LjY2IDczLjI0Ny0xMzQuMTM2IDI1LjEwOC0xOTQuMjU4LTYuNzY2LTguNDUtMjMuNjU5LTI2LjM3Ni03Ni4wNDctODAuNjk4LTg2LjAyNC04OS4yLTkyLjQ2OC05Ni40NTctMTAxLjIxOC0xMTQtNi44NzgtMTMuNzkyLTkuNzgtMjYuMTEtOS43NTktNDEuNDM0LjA0OS0zNS40OSAyMC43NzItNjguMzQ4IDUzLjQ4Ny04NC44MTJDMjkyLjg2MiA4LjA1MyAzMDcuODQgMyAzMTAuOTY4IDNjMS4wMjYgMCAyLjA0NC0uNTM3IDIuMjYzLTEuMTk0LjUzMy0xLjU5OCAyNy40ODItMS43NjMgMzAuODY3LS4xODggMS4zMi42MTQgNS45ODcgMi4xMDggMTAuMzcgMy4zMiAyNC41MDkgNi43NzUgNDYuODEgMjMuMzU2IDY0Ljc1NCA0OC4xNDMgOC43MjIgMTIuMDQ4IDMxLjY0MiA0OC43NTYgNzYuNDM4IDEyMi40MTkgNTguNDMgOTYuMDgzIDYzLjY4OCAxMDQuODcxIDY0LjEzIDEwNy4xODQuMjQ0IDEuMjc0Ljg0IDIuMzE2IDEuMzI3IDIuMzE2LjQ4NSAwIC44NDcuNzg4LjgwNCAxLjc1LS4wNDggMS4wNTYtLjI4IDEuMjUyLS41ODUuNDk0LS4yNzktLjY5MS0uOTUyLS45ODItMS40OTUtLjY0NXMtMi4xNDItLjQ1LTMuNTUtMS43NDRjLTQuODM0LTQuNDQ1LTEzMy44ODctMTM5LjM1Ni0xNjMuOTI0LTE3MS4zNjUtMzQuNDYyLTM2LjcyNi00MC45OS00Mi45ODEtNDkuMDQ3LTQ3LTUuMDE2LTIuNTAxLTYuOTk0LTIuOTA4LTE0LjMyLTIuOTQ2LTcuMzEtLjAzOC05LjI4Ny4zNDMtMTQuMTI1IDIuNzE4LTYuMzUxIDMuMTItMTMuNTg4IDEwLjMxMy0xNi45NDggMTYuODQ2LTEuNTUxIDMuMDE3LTIuMzk0IDYuNzQtMi42OSAxMS44OTItLjUyNyA5LjEzNSAxLjc2NSAxNi4xMyA3LjU5MiAyMy4xNzUgMi4xMjYgMi41NyAzOC4zMTUgNDAuNTk2IDgwLjQyIDg0LjUgNDIuMTAzIDQzLjkwNCA3OS4zODIgODMuMiA4Mi44NCA4Ny4zMjUgMzEuOTg1IDM4LjE1MiA0OC45MzYgOTEuMzQ5IDQ0LjkzIDE0MS0zLjk5NiA0OS41Mi0yNC41NCA5NC4wMDktNTguNjc2IDEyNy4wNjMtMTguMjU1IDE3LjY3Ny0yOS44NzIgMjUuNTUxLTYzLjM0MyA0Mi45MzYtMTIuOTI1IDYuNzEzLTI0LjUxMyAxMi44NDUtMjUuNzUgMTMuNjI2bC0yLjI1IDEuNDIxdjI1OC40NzdjMCAxNTUuMzczLS4zNjQgMjU4LjQ3Ny0uOTE0IDI1OC40NzctLjUwMiAwLTE1LjEyNy0xNC40ODgtMzIuNS0zMi4xOTZ6bS0xNTAuNzgyLTQ1OS45OWM4OC4wMjMtNDUuMTUyIDExMS4xNzItNTcuMjc3IDExNC41NTYtNjAuMDAyIDIuMTUtMS43MyAzLjA5LTMuNTkyIDMuNzAyLTcuMzE2Ljk0LTUuNzM1IDEuMjUtMTIzLjUyLjMzMS0xMjUuOTE0LTEuMDM1LTIuNjk3LTMuNDEzLTEuNzktMTAuNzgyIDQuMTE2QzIxOC4zMTQgNTA0LjgyIDE2Mi44NTUgNTcxLjQ5NiAxMjEuNzQ1IDY0Ny41Yy0xMi43MzUgMjMuNTQ2LTEzLjkyIDI2LjUtMTAuNjMyIDI2LjUuNTQ4IDAgMzAuMTA5LTE0LjkzNCA2NS42OTEtMzMuMTg2eiIgZmlsbD0iI2NlNGI2MiIvPjxwYXRoIGQ9Ik0zMjcuNzUgMTEwMC41NTdMMjk2IDEwNjguMjA0Vjg2MC4wN2MwLTE4Mi4yMzUtLjE4My0yMDguMjA0LTEuNDctMjA4LjY5OC0xLjQ2Ni0uNTYyLTU4LjU0NCAyOC4wMS0yMDkuNTMgMTA0Ljg4Ni00My4xNzUgMjEuOTgyLTc5LjM1MiA0MC40MTgtODAuMzk0IDQwLjk2Ny0xLjc3NC45MzUtMS44NTIuNjg0LTEuMjMyLTMuOTkuMzY0LTIuNzQzIDIuMjQ2LTExLjQ1NiA0LjE4My0xOS4zNjJDMzMuMTg1IDY2OS4yNSA4OC42NSA1NjUuMTcgMTYyLjU2NyA0ODNjMTMuMDUyLTE0LjUwOCA0My40NzItNDQuNjc2IDU3LjkzMy01Ny40NSAyMi44NjMtMjAuMTk5IDUyLjgxOC00Mi45ODYgNzktNjAuMDk3QzMxOC4yIDM1My4yMyAzNTguMDcxIDMzMCAzNjAuMzQ3IDMzMGMuMzU0IDAgLjc1OCA0OC4wMzEuODk4IDEwNi43MzYuMjkyIDEyMi4wNS0uOTQ1IDEwOS42NTIgMTAuNDA1IDEwNC4zNCAyNi40NjItMTIuMzgzIDUzLjYzNC0zOS42NTYgNjUuNTIyLTY1Ljc2NiA5LjM4Ni0yMC42MTUgMTIuMzAzLTM0LjQ0MiAxMi4zMDMtNTguMzEgMC0yNS44NTMtMy40MDktNDAuMjU1LTE0Ljc5LTYyLjQ4Ni05LjcxMi0xOC45Ny0xMi45MDUtMjIuNjA1LTkyLjY2My0xMDUuNTE0LTU0LjI4Ny01Ni40MzItNjkuNjY0LTcyLjU4Ny03OC41MjUtODIuNS0xNC40OTUtMTYuMjE2LTIzLjI2LTMxLjI2OS0yNy42Ni00Ny41LTMuMTg5LTExLjc2Ni0zLjE5MS0zMy41OTMtLjAwNS00NS41IDIuOTYtMTEuMDU4IDExLjA1My0yNi45OTUgMTguMjU1LTM1Ljk0OCAxMy4yOTUtMTYuNTI4IDM0LjIxOC0yOS42NDUgNTMuNzA0LTMzLjY3IDMuMzUyLS42OTIgNS45MDQtMS41NjYgNS42Ny0xLjk0My0uMjMyLS4zNzYgMy4yMS0xLjAwMSA3LjY1LTEuMzg4IDkuMDI0LS43ODggMjMuMTU4LjIwNCAyMi4zMTcgMS41NjUtLjMuNDg2LjU4Mi44ODQgMS45NjEuODg0IDMuOTg1IDAgMTguNDE4IDQuODQ1IDI2Ljc0NSA4Ljk3OSAxNy4xNDggOC41MTEgMzIuNjczIDIyLjA5IDQ2LjMzMiA0MC41MjEgOC43OTcgMTEuODcxIDMxLjM3MSA0OC4wMiA4My4wNTcgMTMzQzU1MS42NzggMjY3Ljk2MyA1NjAgMjgyLjA3MyA1NjAgMjg0LjY0NWMwIDQuNDc2IDYuMjA4IDEwLjY5NS05OC40MTEtOTguNTg4LTIwLjMwMS0yMS4yMDctNDkuMzc1LTUxLjgzMi02NC42MS02OC4wNTctNDkuMTIzLTUyLjMxOC01MS44NzQtNTQuNTA4LTY4LjQ3OS01NC40OS03LjgxMi4wMDctOS42NzIuMzYyLTE0LjA4NiAyLjY4My02LjM3IDMuMzUtMTMuNjggMTAuNjg2LTE2LjY0NSAxNi43MDMtMS44OCAzLjgxNi0yLjI2NiA2LjIzLTIuMjU0IDE0LjEwNC4wMTMgOC40MjYuMzI4IDEwLjA5OCAyLjc4NSAxNC43ODYgMy4xODEgNi4wNy0uMjkyIDIuMzQ0IDg5LjIwMiA5NS43MTQgMzcuNDI5IDM5LjA1IDcwLjA4NSA3My4yNSA3Mi41NyA3NiAyNi42NzkgMjkuNTIzIDQzLjM2OCA2NS4zMTQgNDkuNDI3IDEwNiAxLjk3IDEzLjIzIDEuOTM5IDQwLjI5My0uMDYzIDU0LjY0OC03LjcwOSA1NS4yNjgtMzguMzAzIDEwNC43NS04My45MzYgMTM1Ljc1Ny0xMS4wOCA3LjUzLTI1LjEyIDE1LjQyOS00NS41IDI1LjYwMS03LjQyNSAzLjcwNi0xNC43MzcgNy42MTQtMTYuMjUgOC42ODRsLTIuNzUgMS45NDZ2MjU4LjQzMmMwIDE0Mi4xMzgtLjMzNyAyNTguNDEyLS43NSAyNTguMzg3LS40MTItLjAyNS0xNS4wMzctMTQuNjA0LTMyLjUtMzIuMzk4ek0xNjEuNSA2NDguOTE1YzYxLjY3LTMxLjU1MyAxMTYuNTA4LTU5LjkxNSAxMjQuMTE2LTY0LjE5MiAzLjIxNy0xLjgwOSA2Ljg3LTQuODAzIDguMTE2LTYuNjU0bDIuMjY4LTMuMzY1di02Mi43N2MwLTM0LjUyNC0uMjczLTYzLjQ4Mi0uNjA3LTY0LjM1Mi0xLjI0LTMuMjMtNC43MDEtMS4yODQtMTkuMTk1IDEwLjc4Ni01OS4zNDcgNDkuNDI0LTEwNy45OTggMTA3LjIwMi0xNDUuNjIyIDE3Mi45NEMxMjAuNzI0IDY0OC41MjUgMTA5IDY3MS4xNyAxMDkgNjcyLjk4NmMwIC41NTguNzg4IDEuMDEyIDEuNzUgMS4wMDcuOTYzLS4wMDQgMjMuOC0xMS4yODkgNTAuNzUtMjUuMDc3ek0xLjA3OSA3OTguNDE3Yy4wNDgtMS4xNjUuMjg1LTEuNDAyLjYwNC0uNjA0LjI4OS43MjEuMjUzIDEuNTg0LS4wNzkgMS45MTYtLjMzMi4zMzItLjU2OC0uMjU4LS41MjUtMS4zMTJ6bTU2MC01MTJjLjA0OC0xLjE2NS4yODUtMS40MDIuNjA0LS42MDQuMjg5LjcyMS4yNTMgMS41ODQtLjA3OSAxLjkxNi0uMzMyLjMzMi0uNTY4LS4yNTgtLjUyNS0xLjMxMnoiIGZpbGw9IiNjYjQyNWIiLz48cGF0aCBkPSJNMzI3LjczIDExMDAuMjE0TDI5NiAxMDY4LjQyOFY2NTFoLTIuMDM1Yy0xLjkyMyAwLTU2LjQ4MiAyNy40MjgtMjE5LjI2MSAxMTAuMjMtMzguOTM4IDE5LjgwNi03MS4wNCAzNS43NjgtNzEuMzM3IDM1LjQ3LTEuNTItMS41MiA5LjE1Mi00My4xMjMgMTcuNjIzLTY4LjcgMjMuNzg1LTcxLjgwOCA1OS42ODctMTQwLjE4NCAxMDUuNTM3LTIwMSA0OS4zNzgtNjUuNDk2IDExNC4xMTktMTI0LjYwMiAxODQuOTczLTE2OC44NzdDMzI5LjQyOCAzNDYuOTIgMzU3LjcxOCAzMzEgMzU5LjY5NyAzMzFjMS4wNDkgMCAxLjM0MiAyMC4xMjYgMS41NDggMTA2LjI1bC4yNTUgMTA2LjI1IDIuMTU4LjMwN2MxLjE4Ny4xNyA1LjkxMi0xLjU3NSAxMC41LTMuODc3IDM4LjkzOC0xOS41MzQgNjcuMTQzLTU3LjQ2IDc0LjI2LTk5Ljg1NiAyLjAyOC0xMi4wODUgMi4wNTItMzQuMDg4LjA1LTQ1LjY5My00LjEwOC0yMy44LTE0Ljk3OC00Ny4yMDctMzAuMzQzLTY1LjM0LTYuNTktNy43NzgtMzIuNTY2LTM1LjE5OC03OC4xNjUtODIuNTEzLTg0LjkxNi04OC4xMTEtODguMzEyLTkxLjk3NS05Ny41NzQtMTExLjAyOC02LjgwMy0xMy45OTQtOC42NjYtMjIuMzc5LTguNjY2LTM5IDAtMTUuNjUyIDEuNjItMjMuNjY2IDcuNTY0LTM3LjQxMyAxMS4zMDUtMjYuMTUgMzYuNDE2LTQ3LjMyOSA2NC41NDgtNTQuNDQgNS4wNC0xLjI3NCA4LjkyNS0yLjU1NiA4LjYzMi0yLjg1czIuNjUzLS44NDYgNi41NDYtMS4yM2M4LjMyNS0uODIgMjMuODMyLjI4NCAyMS44MjggMS41NTQtLjk0NS42LS42MjMuODUzIDEuMDk4Ljg2NCA0LjI0Ni4wMjYgMTcuMjczIDQuMDc0IDI1LjY0NyA3Ljk3IDE4LjAzNyA4LjM4OCAzMy44MjMgMjEuNzYyIDQ3LjgwMyA0MC40OTQgMTAuNzUgMTQuNDA0IDQzLjMxMiA2Ny4wNDQgMTMwLjg2NiAyMTEuNTUxIDEzLjE4MiAyMS43NTYgMTUuMTAyIDI3LjU3NiA2LjUxNiAxOS43NS0xLjk2Mi0xLjc4Ny0yNC44NTQtMjUuNTI1LTUwLjg3Mi01Mi43NXMtNTYuMzQzLTU4Ljk1LTY3LjM4OC03MC41LTMwLjAzNi0zMS41NzUtNDIuMjAzLTQ0LjVjLTQ1LjAzNy00Ny44NDctNDkuMTA0LTUxLjE1LTYzLjgwNS01MS44MTItMTAuODItLjQ4OC0xNy41ODUgMi4wMy0yNS4wNTggOS4zMjUtOS41NzYgOS4zNS0xMy4xNzcgMjAuOTctOS45NTUgMzIuMTMgMy4yIDExLjA5LTMuNzY2IDMuMjM4IDg1LjQ5NCA5Ni4zNTcgMzcuMTY4IDM4Ljc3NSA3MS4xODQgNzQuMzUxIDc1LjU5MiA3OS4wNTggMjcuOTc2IDI5Ljg3MyA0NC42MTggNjMuMzA1IDUxLjk5MSAxMDQuNDQyIDIuMTY1IDEyLjA3NyAyLjk3MiAzOS4zOSAxLjU0OSA1Mi40MDQtNi42OCA2MS4wODMtMzguNTQ2IDExMi44NDMtOTAuMTEzIDE0Ni4zNjgtNC42NzUgMy4wMzktMTkuNzUgMTEuMzg2LTMzLjUgMTguNTQ5bC0yNSAxMy4wMjMtLjI1MiAyNTguNTc4Yy0uMTM4IDE0Mi4yMTgtLjU5OCAyNTguNTc4LTEuMDIgMjU4LjU3OHMtMTUuMDQ4LTE0LjMwNC0zMi40OTktMzEuNzg2ek0xNzMuODMyIDY0Mi44NjljODAuOTE3LTQxLjQ4OCAxMTEuOTEyLTU3LjU5NSAxMTUuODIyLTYwLjE4NiA2LjY2MS00LjQxNiA2LjM0NS0uODU1IDYuMzQ1LTcxLjM4NyAwLTYzLjUwNS0uMTMzLTY2LjI5Ni0zLjE2MS02Ni4yOTYtLjQxOSAwLTYuMDY2IDQuMzQ4LTEyLjU1IDkuNjYxLTUwLjUwMSA0MS4zODgtOTUuMDkgOTAuNzMxLTEyOS41MyAxNDMuMzM5LTE5LjA0NyAyOS4wOTctNDIuNzIyIDcyLjA0OS00MS40ODYgNzUuMjY5LjM2NS45NTIuOTQgMS43MzEgMS4yNzkgMS43MzFzMjguODE1LTE0LjQ1OSA2My4yODEtMzIuMTMxek0xLjA4IDc5OC40MTdjLjA0OC0xLjE2NS4yODUtMS40MDIuNjA0LS42MDQuMjg5LjcyMS4yNTMgMS41ODQtLjA3OSAxLjkxNi0uMzMyLjMzMi0uNTY4LS4yNTgtLjUyNS0xLjMxMnoiIGZpbGw9IiNjOTM5NTMiLz48cGF0aCBkPSJNMzI4LjI1IDExMDAuMjI0TDI5NyAxMDY4LjIxOFY4NjEuNjc0YzAtMTM1LjM4Mi0uMzQ1LTIwNy40NS0xLTIwOS4xNzYtLjc3NC0yLjAzNC0xLjQ2LTIuNDg3LTMuMDIyLTEuOTkxLTIuMjM4LjcxLTEwMC40NyA1MC4zODItMjE0Ljg3IDEwOC42NUMzNy4xOSA3NzkuOTk3IDMuNTggNzk2LjkxNCAzLjQxNSA3OTYuNzVjLS4xNjQtLjE2NC43NTItNS4yNTYgMi4wMzUtMTEuMzE2IDE2LjMyNy03Ny4wODYgNTUuODUtMTY1LjM0NyAxMDYuNTg2LTIzOC4wMjJDMTY2LjUgNDY5LjM5OSAyNDAuNTY3IDQwMC42ODUgMzI0IDM1MC43NjQgMzM2LjE5MyAzNDMuNDcgMzU4LjYxMyAzMzEgMzU5LjUzNyAzMzFjLjI1NSAwIC40NjMgNDcuMjEzLjQ2MyAxMDQuOTE4IDAgNTcuNzA1LjI3MyAxMDUuNjMuNjA3IDEwNi41IDIuNTIgNi41NjUgMzAuNDAyLTkuNDA2IDQ5LjUzMi0yOC4zNyA0OS44MTMtNDkuMzg1IDU0LjMwNS0xMjcuNzQyIDEwLjQ1Ny0xODIuNDI1LTYuODY2LTguNTYzLTIyLjI4Ni0yNC45Mi04Mi42MDMtODcuNjIzLTYxLjIyMy02My42NDUtNjkuNzc4LTcyLjcwMy03OC40NDktODMuMDYxLTE4LjIwNS0yMS43NDgtMjUuNTIzLTQwLjEyMi0yNS41MzctNjQuMTI0LS4wMS0xNy4yNTIgMy4wNzUtMjkuNzI1IDExLjA2Mi00NC43MTUgOC45MzgtMTYuNzc0IDIzLjMwNC0zMC41MTMgNDEuNDMxLTM5LjYyMiAxMC4xNTItNS4xMDIgMjMuMTU3LTkuMzM3IDI5LjQxLTkuNTc4bDIuNTktLjEtMi41LS43MjdDMzExLjkyMS44ODQgMzI3LjYyNS0uMjYgMzM2LjEyMS42MDZjNS41LjU2IDYuNzQzLjkzNSA0Ljg3OSAxLjQ3My0yLjM5Ni42OTItMi4zNzIuNzI2LjU2Mi44MjEgNS42OTIuMTg2IDE4Ljg4OCA0LjIxMiAyOC4xNzIgOC41OTcgMTguNDU4IDguNzE3IDMzLjQ0MyAyMS4zOTUgNDcuNDkzIDQwLjE4IDguNTU1IDExLjQzNyAzNS4yMzQgNTQuMTUyIDg1LjQ1OSAxMzYuODIzIDU3LjEzIDk0LjAzNyA1OS4xMzUgOTcuNSA1Ni40NjYgOTcuNS0uNTQxIDAtMzAuODE3LTMxLjE2Mi02Ny4yOC02OS4yNS04Ny4xNDUtOTEuMDI3LTgwLjUyNi04NC4wNzgtMTA0LjU0Mi0xMDkuNzUtMjguMDYtMjkuOTk2LTM2LjA0OC0zNy41MDctNDMuNjY2LTQxLjA2Mi0xNC44MTUtNi45MTItMjkuMDc2LTMuOTItNDAuNTAzIDguNDk2LTUuNjAyIDYuMDg3LTguMzUgMTIuNDI2LTguOTEgMjAuNTUtLjUwNSA3LjMxOCAxLjcxNCAxNC43MjQgNi41MzQgMjEuODEyIDEuNDkzIDIuMTk2IDM3LjQwOCA0MC4xNTMgNzkuODEgODQuMzQ5IDQyLjQwMyA0NC4xOTUgNzkuNjYgODMuMjggODIuNzkzIDg2Ljg1NSAxMi42MSAxNC4zODYgMjUuOTY3IDM2LjU0OSAzMy41MDcgNTUuNiAyOS42NTUgNzQuOTIyIDEwLjQ1OSAxNjEuOTUyLTQ3Ljc4MiAyMTYuNjI4LTE2LjgxNyAxNS43ODctMzEuMDg0IDI1LjA4OC02Ni4zNTUgNDMuMjUzLTExLjQwNyA1Ljg3NS0yMS4wODIgMTEuMjA4LTIxLjUgMTEuODVTMzYwLjI3NSA3MzIuNTQgMzYwIDg3NC4zNjZsLS41IDI1Ny44NjV6bS0xNjEuNTYyLTQ1My4zM2M3OC41MDItNDAuMjU0IDExOC4yNi02MC44NzUgMTIyLjUzNy02My41NTQgNy43MTYtNC44MzMgNy4yMzctLjQ2MiA3LjU5Mi02OS4zOTUuMTc1LTMzLjkwNS0uMDc4LTYzLjE3NS0uNTYzLTY1LjA0NC0uNTA1LTEuOTUxLTEuNjE0LTMuNTQtMi42MDMtMy43My0zLjUwNy0uNjc1LTM2LjY0IDI3Ljc3Ny02Mi42NiA1My44MTEtNDcuMzM1IDQ3LjM1Ny04Ny4zMzYgMTAyLjg0LTExOC40NjQgMTY0LjMxMi00LjU5IDkuMDYyLTUuMDQ4IDExLjcwNi0yLjAzIDExLjcwNi43NTggMCAyNi4wNDQtMTIuNjQ4IDU2LjE5LTI4LjEwNnpNMS4wNzggNzk4LjQxN2MuMDQ5LTEuMTY1LjI4Ni0xLjQwMi42MDUtLjYwNC4yODkuNzIxLjI1MyAxLjU4NC0uMDc5IDEuOTE2LS4zMzIuMzMyLS41NjgtLjI1OC0uNTI1LTEuMzEyeiIgZmlsbD0iI2M3MzI0ZCIvPjxwYXRoIGQ9Ik0zMjguMjUyIDEwOTkuNWwtMzEuMjQ3LTMxLjgyMi0uMjUzLTIwOC41ODlMMjk2LjUgNjUwLjVsLTIuMDQtLjI5MmMtMS45NzEtLjI4Mi01OC4yMjcgMjcuOTE0LTIxNi4zNjEgMTA4LjQ0NEMzNy43MjkgNzc5LjIxIDQuNDY2IDc5NS44IDQuMTgzIDc5NS41MTdjLS4yODMtLjI4My40OTctNS4xMjggMS43MzQtMTAuNzY2IDIxLjI2LTk2Ljk2MyA3NS40NTUtMjA0Ljg0MyAxNDIuODczLTI4NC4zOTggNTcuMDM0LTY3LjMwMSAxMjQuOTgzLTEyMi40NjggMjAzLjQ2LTE2NS4xODZsNy43NS00LjIxOXYyMTMuMDE0bDIuNTA0LjYyOGM2LjQ2NiAxLjYyMyAzMi45MTYtMTQuOTI0IDQ4LjAzMS0zMC4wNDkgMTUuODk5LTE1LjkwOCAyNi4yOS0zMi43OTUgMzMuNDg4LTU0LjQyIDEzLjE0My0zOS40OTIgNy4yNTQtODQuMTY0LTE1LjY2LTExOC43NzYtOC4wNjctMTIuMTg3LTE3LjI5Ni0yMi4yMjYtODUuODEtOTMuMzQ1LTc0LjgxLTc3LjY1Mi04Mi43OTYtODYuMjk4LTkxLjYzLTk5LjE5NS02Ljc3Ni05Ljg5LTExLjA5OS0xOC45NDktMTQuMjI0LTI5LjgwNS0zLjE3OC0xMS4wMzktMy4xMTgtMzQuMTI2LjExNy00NS41IDYuMjk5LTIyLjE0NiAyMS4wMDUtNDIuNTU5IDM5LjUxMi01NC44NDIgMTEuOTU0LTcuOTM1IDMxLjYyLTE1LjQwMiA0MS42MS0xNS44bDMuNTYyLS4xNDItNC0uNjZDMzEwLjU0NS45MDggMzI5LjQyNC0uMzA2IDMzNyAuODAyYzUuNy44MzQgNi4wMDcuOTgxIDIuNSAxLjE5Ny0zLjY0NS4yMjMtMy40NjcuMzIxIDIgMS4xMDEgMjguMTkzIDQuMDI0IDU1LjczOCAyMi4xNTEgNzYuNDQ0IDUwLjMwNyA5LjQ1OCAxMi44NjIgOTMuMjA5IDE0OC43MzcgMTM1LjM4IDIxOS42MzcgNi40MjMgMTAuOCA3LjIzOSAxMy44IDIuNTUzIDkuMzkzLTUuOTMtNS41NzctMTMzLjYwMi0xMzkuMDM0LTE2NC4wNTMtMTcxLjQ4NkMzNTYuODY4IDczLjY5NyAzNTIuOTIxIDY5Ljk1OCAzNDQgNjUuNjQ0Yy01LjgyNy0yLjgxOS03LjQzMi0zLjE0Mi0xNS41LTMuMTI0LTExLjE4NC4wMjUtMTYuNDQ0IDIuMjg3LTI0LjY1IDEwLjYtNy42OTggNy44MDItMTAuMjAyIDE0LjQwOS05LjYxOCAyNS4zOC40NzUgOC45MTQgMi45MjIgMTQuOTA0IDkuMTE1IDIyLjMxNyAxLjkyNyAyLjMwNyAzNC4yNTcgMzYuMjU0IDcxLjg0NCA3NS40MzkgMzcuNTg3IDM5LjE4NCA3My4wMyA3Ni4xOTQgNzguNzYgODIuMjQ0IDI3LjU5MiAyOS4xMjUgNDQuNjg0IDYxLjI0MiA1Mi42NyA5OC45NjcgMy40OSAxNi40ODggNC40NTQgNDkuMjYyIDEuOTU4IDY2LjUzMy01LjE1MiAzNS42NDEtMjAuMjI4IDcwLjE1NS00Mi41OSA5Ny41LTguNTY1IDEwLjQ3NS0yNi4zMzQgMjcuMTMzLTM3LjAyMyAzNC43MS0xMi43MTQgOS4wMTEtMTguMjg3IDEyLjI0Mi00NS4zNSAyNi4yOWwtMjMuMTE2IDEyLS41IDI1OC40MTItLjUgMjU4LjQxMXptLTE2MC4zMi00NTIuNzI3YzY3LjgxMi0zNC43NjcgMTEyLjk4NC01OC4xMjcgMTE5LjcxLTYxLjkwNyA5LjU0NC01LjM2MyA4LjgxOS4zMzcgOS4xNDUtNzEuODY2LjE1OC0zNC45MjUuMDM3LTY0LjUxMy0uMjY5LTY1Ljc1LS45ODktNC00Ljk3Mi0yLjgyLTEzLjM0NyAzLjk2LTcwLjg4IDU3LjM3Mi0xMjQuMzIgMTIyLjk5Ni0xNjguNTEzIDIwNi45MzUtNy43NTMgMTQuNzI0LTguNTU0IDE4LjkwOS0zLjMgMTcuMjQxIDEuMTAzLS4zNSAyNi41Ni0xMy4yMjYgNTYuNTczLTI4LjYxM3pNMS4wNzggNzk4LjQxN2MuMDQ4LTEuMTY1LjI4NS0xLjQwMi42MDQtLjYwNC4yODkuNzIxLjI1MyAxLjU4NC0uMDc5IDEuOTE2LS4zMzIuMzMyLS41NjgtLjI1OC0uNTI1LTEuMzEyeiIgZmlsbD0iI2M2MmI0NyIvPjwvc3ZnPg==',
});

document.querySelectorAll('.storage-driver-option[data-storage-driver]').forEach((option) => {
  const driver = option.dataset.storageDriver;
  const logo = option.querySelector('img');
  if (logo && Object.hasOwn(STORAGE_DRIVER_LOGOS, driver)) {
    logo.src = STORAGE_DRIVER_LOGOS[driver];
  }
});

function appendStorageDriverMark(container, driver) {
  container.replaceChildren();
  if (Object.hasOwn(STORAGE_DRIVER_LOGOS, driver)) {
    const logo = document.createElement('img');
    logo.src = STORAGE_DRIVER_LOGOS[driver];
    logo.alt = '';
    logo.decoding = 'async';
    container.append(logo);
    return;
  }
  container.innerHTML = '<svg class="icon" aria-hidden="true"><use href="/icons.svg#database"></use></svg>';
}

const storageDriverFields = {
  local: [
    ['root', '本地目录（留空即 uploads/）', 'D:\\images'],
  ],
  s3: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['endpoint', 'API Endpoint', 'https://s3.region.amazonaws.com', 'url'],
    ['bucket', 'Bucket', 'imgbed'], ['region', 'Region', 'us-east-1'],
    ['access_key_id', 'Access Key ID', '', 'text', true],
    ['secret_access_key', 'Secret Access Key', '', 'password', true],
  ],
  r2: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['endpoint', 'R2 S3 Endpoint', 'https://<account-id>.r2.cloudflarestorage.com', 'url'],
    ['bucket', 'Bucket', 'imgbed'], ['region', 'Region', 'auto'],
    ['access_key_id', 'Access Key ID', '', 'text', true],
    ['secret_access_key', 'Secret Access Key', '', 'password', true],
  ],
  oss: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['endpoint', 'OSS Endpoint', 'https://oss-cn-hangzhou.aliyuncs.com', 'url'],
    ['region', 'Region（V4 签名）', 'oss-cn-hangzhou'],
    ['bucket', 'Bucket', 'imgbed'], ['access_key_id', 'Access Key ID', '', 'text', true],
    ['access_key_secret', 'Access Key Secret', '', 'password', true],
  ],
  cos: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['bucket', 'Bucket 名称（不含 AppId）', 'imgbed'], ['region', 'Region', 'ap-guangzhou'],
    ['app_id', 'AppId', ''], ['secret_id', 'SecretId', '', 'text', true],
    ['secret_key', 'SecretKey', '', 'password', true],
  ],
  kodo: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['bucket', 'Bucket', 'imgbed'], ['access_key', 'Access Key', '', 'text', true],
    ['secret_key', 'Secret Key', '', 'password', true],
  ],
  uss: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['service', '服务名称', ''], ['operator', '操作员名称', '', 'text', true],
    ['password', '操作员密码', '', 'password', true],
  ],
  sftp: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['root', '远端根目录', '/var/www/images'], ['host', 'Host', 'sftp.example.com'],
    ['port', 'Port', '22', 'number'], ['username', '用户名', ''],
    ['password', '密码（与私钥二选一）', '', 'password', true],
    ['private_key', '私钥（与密码二选一）', '-----BEGIN OPENSSH PRIVATE KEY-----', 'textarea', true],
    ['passphrase', '私钥口令（可选）', '', 'password', true],
    ['use_agent', '使用服务器 SSH Agent', '', 'checkbox', false, false],
  ],
  ftp: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['root', '远端根目录', '/images'], ['host', 'Host', 'ftp.example.com'],
    ['port', 'Port', '21', 'number'], ['username', '用户名', ''],
    ['password', '密码', '', 'password', true],
    ['ssl', '使用 FTPS 加密连接', '', 'checkbox', false, false],
    ['passive', '使用被动模式（当前驱动仅支持）', '', 'checkbox', false, true],
  ],
  webdav: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['base_uri', 'WebDAV 地址', 'https://dav.example.com/remote.php/dav/files/user', 'url'],
    ['prefix', '保存前缀（可选）', 'imgbed'], ['username', '用户名（可选）', '', 'text', true],
    ['password', '密码（可选）', '', 'password', true],
    ['auth_type', '认证方式（auto/password/digest/none）', 'auto'],
  ],
  minio: [
    ['url', '访问域名 / CDN', 'https://images.example.com', 'url'],
    ['endpoint', 'MinIO Endpoint', 'https://minio.example.com', 'url'],
    ['bucket', 'Bucket', 'imgbed'], ['region', 'Region', 'us-east-1'],
    ['access_key', 'Access Key', '', 'text', true],
    ['secret_key', 'Secret Key', '', 'password', true],
    ['bucket_endpoint', 'Endpoint 已包含 Bucket', '', 'checkbox', false, false],
  ],
};

const storageCommonFields = [
  ['queries', '公开 URL 参数（可选，禁止填写 Token）', '?x-oss-process=...', 'text'],
];

const requiredStorageFields = {
  s3: new Set(['url', 'bucket', 'access_key_id', 'secret_access_key']),
  r2: new Set(['url', 'endpoint', 'bucket', 'access_key_id', 'secret_access_key']),
  oss: new Set(['url', 'endpoint', 'region', 'bucket', 'access_key_id', 'access_key_secret']),
  cos: new Set(['url', 'bucket', 'region', 'app_id', 'secret_id', 'secret_key']),
  kodo: new Set(['url', 'bucket', 'access_key', 'secret_key']),
  uss: new Set(['url', 'service', 'operator', 'password']),
  sftp: new Set(['url', 'root', 'host', 'username']),
  ftp: new Set(['url', 'root', 'host', 'username', 'password']),
  webdav: new Set(['url', 'base_uri']),
  minio: new Set(['url', 'endpoint', 'bucket', 'access_key', 'secret_key']),
};

function updateStorageDriverButton(driver) {
  const mark = $('#storageDriverButtonMark');
  appendStorageDriverMark(mark, driver);
  const label = storageDriverLabels[driver] || driver;
  $('#storageDriverLabel').textContent = label;
  $('#storageDriverButton').setAttribute('aria-label', `存储类型：${label}`);
  document.querySelectorAll('[data-storage-driver]').forEach((option) => {
    option.setAttribute('aria-checked', String(option.dataset.storageDriver === driver));
  });
}

function selectStorageDriver(driver) {
  $('#storageStrategyDriver').value = driver;
  updateStorageDriverButton(driver);
  syncStorageStrategyFields();
  $('#storageStrategyForm').classList.remove('storage-menu-open');
  setFloatingMenu($('#storageDriverMenu'), $('#storageDriverButton'), false);
}

function setStorageDriverMenu(open) {
  const menu = $('#storageDriverMenu');
  const button = $('#storageDriverButton');
  const form = $('#storageStrategyForm');
  if (!open) {
    form.classList.remove('storage-menu-open');
    menu.classList.remove('opens-up');
    menu.style.maxHeight = '';
    setFloatingMenu(menu, button, false);
    return;
  }
  const bounds = button.getBoundingClientRect();
  const spaceAbove = bounds.top - 12;
  const spaceBelow = window.innerHeight - bounds.bottom - 12;
  const opensUp = spaceBelow < 300 && spaceAbove > spaceBelow;
  menu.classList.toggle('opens-up', opensUp);
  menu.style.maxHeight = `${Math.max(160, Math.min(474, (opensUp ? spaceAbove : spaceBelow) - 8))}px`;
  form.classList.add('storage-menu-open');
  setFloatingMenu(menu, button, true, true);
}

function syncStorageStrategyFields() {
  const driver = $('#storageStrategyDriver').value;
  const fields = [
    ...(storageDriverFields[driver] || []),
    ...(driver === 'local' ? [] : storageCommonFields),
  ];
  const container = $('#storageConfigFields');
  container.replaceChildren();
  for (const [key, label, placeholder, type = 'text', secret = false, defaultChecked = false] of fields) {
    const field = document.createElement('label');
    field.className = 'text-field';
    const caption = document.createElement('span');
    caption.textContent = label;
    const input = document.createElement(type === 'textarea' ? 'textarea' : 'input');
    input.name = key;
    if (input instanceof HTMLInputElement) input.type = type;
    input.placeholder = placeholder;
    input.autocomplete = secret ? 'new-password' : 'off';
    if (input instanceof HTMLTextAreaElement) {
      input.rows = 7;
      input.spellcheck = false;
    }
    if (input instanceof HTMLInputElement && type === 'checkbox') {
      input.checked = Boolean(defaultChecked);
      field.classList.add('storage-checkbox-field');
      field.append(input, caption);
    } else {
      if (requiredStorageFields[driver]?.has(key)) input.required = true;
      field.append(caption, input);
    }
    container.append(field);
  }
}

function renderStorageStrategies(strategies) {
  const list = $('#storageStrategiesList');
  list.replaceChildren();
  for (const strategy of strategies) {
    const row = document.createElement('article');
    row.className = 'storage-strategy-row';
    const mark = document.createElement('span');
    mark.className = 'storage-provider-mark';
    appendStorageDriverMark(mark, strategy.driver);
    const copy = document.createElement('div');
    copy.className = 'storage-strategy-copy';
    const detail = strategy.driver === 'local'
      ? '默认存储在服务器本地目录'
      : `${storageDriverLabels[strategy.driver] || strategy.driver}${strategy.hasSecrets ? ' · 凭据已加密保存' : ''}`;
    copy.innerHTML = '<strong></strong><span></span>';
    copy.querySelector('strong').textContent = `${strategy.name}${strategy.isDefault ? ' · 默认' : ''}`;
    copy.querySelector('span').textContent = detail;
    const actions = document.createElement('div');
    if (!strategy.isDefault) {
      actions.append(managementAction('设为默认', async () => {
        try {
          await api(`/storage-strategies/${strategy.id}`, { method: 'PATCH', body: { isDefault: true } });
          await loadStorageStrategies();
          toast('默认上传存储已更新');
        } catch (error) {
          toast(error.message);
        }
      }));
    }
    actions.append(managementAction('测试连接', async () => {
      try {
        await api(`/storage-strategies/${strategy.id}/test`, { method: 'POST' });
        toast(`${strategy.name} 连接正常`);
      } catch (error) {
        toast(error.message);
      }
    }));
    row.append(mark, copy, actions);
    list.append(row);
  }
}

async function loadStorageStrategies() {
  const data = await api('/storage-strategies');
  renderStorageStrategies(data.strategies);
}

async function openStorageStrategies() {
  try {
    await loadStorageStrategies();
    $('#settingsDialog').close();
    setStorageDriverMenu(false);
    $('#storageStrategyResult').classList.add('hidden');
    $('#storageStrategyForm').reset();
    updateStorageDriverButton($('#storageStrategyDriver').value);
    syncStorageStrategyFields();
    openHeavyDialog($('#storageStrategiesDialog'));
  } catch (error) {
    toast(error.message);
  }
}

$('#settingsButton').addEventListener('click', () => openHeavyDialog($('#settingsDialog')));
$('#storageStrategiesButton').addEventListener('click', openStorageStrategies);
$('#storageDriverButton').addEventListener('click', () => {
  const button = $('#storageDriverButton');
  setStorageDriverMenu(button.getAttribute('aria-expanded') !== 'true');
});
document.querySelectorAll('[data-storage-driver]').forEach((option) => {
  option.addEventListener('click', () => selectStorageDriver(option.dataset.storageDriver));
});
$('#storageDriverMenu').addEventListener('wheel', (event) => {
  const menu = event.currentTarget;
  const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE
    ? 32
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? menu.clientHeight
      : 1;
  menu.scrollTop += event.deltaY * multiplier;
  event.preventDefault();
}, { passive: false });
$('#storageStrategyForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const driver = $('#storageStrategyDriver').value;
  const config = Object.fromEntries(
    [...document.querySelectorAll('#storageConfigFields input, #storageConfigFields textarea')]
      .map((input) => [
        input.name,
        input instanceof HTMLInputElement && input.type === 'checkbox' ? input.checked : input.value,
      ]),
  );
  const button = $('#saveStorageStrategyButton');
  button.disabled = true;
  try {
    await api('/storage-strategies', {
      method: 'POST',
      body: { name: $('#storageStrategyName').value, driver, config },
    });
    $('#storageStrategyResult').textContent = '存储策略已保存。可先点击“测试连接”，再将它设为默认上传策略。';
    $('#storageStrategyResult').classList.remove('hidden');
    $('#storageStrategyForm').reset();
    updateStorageDriverButton($('#storageStrategyDriver').value);
    syncStorageStrategyFields();
    await loadStorageStrategies();
  } catch (error) {
    $('#storageStrategyResult').textContent = error.message;
    $('#storageStrategyResult').classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
});
$('#storageCheckButton').addEventListener('click', async () => {
  const button = $('#storageCheckButton');
  button.disabled = true;
  $('#maintenanceResult').classList.remove('hidden');
  $('#maintenanceResult').textContent = '正在核对数据库记录与磁盘文件…';
  try {
    const data = await api('/maintenance/storage-check');
    const { audit } = data;
    $('#maintenanceResult').textContent = audit.healthy
      ? `存储健康；未发现缺失或孤立文件，磁盘剩余 ${formatBytes(audit.disk.free)}。`
      : `发现 ${audit.missingFiles.length} 个缺失文件、${audit.orphanFiles.length} 个孤立文件；磁盘剩余 ${formatBytes(audit.disk.free)}。`;
  } catch (error) {
    $('#maintenanceResult').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#databaseBackupButton').addEventListener('click', async () => {
  const button = $('#databaseBackupButton');
  button.disabled = true;
  try {
    const response = await fetch('/api/v1/maintenance/database-backup', {
      headers: { [state.header]: authValue() },
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error?.message || `HTTP ${response.status}`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `imgbed-database-${new Date().toISOString().slice(0, 10)}.db`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('数据库备份已导出；记得同时备份 uploads/');
    await refreshStatus();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

function managementAction(label, action, danger = false) {
  const button = document.createElement('button');
  button.className = `${danger ? 'text-button danger-text' : 'text-button'} compact ripple-target`;
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', action);
  bindRipple(button);
  return button;
}

function renderManagementLists() {
  const albumsList = $('#albumsList');
  albumsList.replaceChildren();
  if (!state.albums.length) {
    albumsList.textContent = '还没有相册。';
  }
  for (const album of state.albums) {
    const row = document.createElement('article');
    row.className = 'management-row';
    const copy = document.createElement('div');
    copy.innerHTML = `<strong></strong><span></span>`;
    copy.querySelector('strong').textContent = album.name;
    copy.querySelector('span').textContent = `${album.count} 张图片${album.description ? ` · ${album.description}` : ''}`;
    const actions = document.createElement('div');
    actions.append(
      managementAction('分享', () => {
        $('#albumsDialog').close();
        openShareDialog({ albumId: album.id, name: album.name });
      }),
      managementAction(
        '删除',
        async () => {
          if (!confirm(`删除相册「${album.name}」？图片本身不会被删除。`)) return;
          try {
            await api(`/albums/${album.id}`, { method: 'DELETE' });
            await loadManagementData();
            delete state.albumCovers[album.id];
            persistAlbumCovers();
            $('#albumCreateResult').textContent = `已删除相册「${album.name}」，图片本身未被删除。`;
            $('#albumCreateResult').classList.remove('hidden');
            if (state.view === 'albums') await loadAlbumsView();
          } catch (error) {
            toast(error.message);
          }
        },
        true,
      ),
    );
    row.append(copy, actions);
    albumsList.append(row);
  }

  const sharesList = $('#sharesList');
  sharesList.replaceChildren();
  if (!state.shares.length) sharesList.textContent = '还没有有效分享。';
  for (const share of state.shares) {
    const row = document.createElement('article');
    row.className = 'management-row';
    const copyText = document.createElement('div');
    const expiry = share.expiresAt
      ? `有效期至 ${new Date(share.expiresAt).toLocaleString('zh-CN')}`
      : '长期有效';
    copyText.innerHTML = `<strong></strong><span></span>`;
    copyText.querySelector('strong').textContent = share.targetName;
    copyText.querySelector('span').textContent =
      `${expiry}${share.passwordProtected ? ' · 密码保护' : ''}`;
    const actions = document.createElement('div');
    actions.append(
      managementAction('复制', () => copy(share.url).catch((error) => toast(error.message))),
      managementAction(
        '撤销',
        async () => {
          try {
            await api(`/shares/${share.id}`, { method: 'DELETE' });
            toast('分享已撤销');
            await loadManagementData();
          } catch (error) {
            toast(error.message);
          }
        },
        true,
      ),
    );
    row.append(copyText, actions);
    sharesList.append(row);
  }
}

async function loadManagementData() {
  const [albumsData, tagsData, sharesData] = await Promise.all([
    api('/albums'),
    api('/tags'),
    api('/shares'),
  ]);
  state.albums = albumsData.albums;
  state.tags = tagsData.tags;
  state.shares = sharesData.shares;
  renderFilterOptions();
  renderManagementLists();
}

async function openAlbumsManager(context = 'manager') {
  try {
    await loadManagementData();
    state.albumCreateContext = context;
    if ($('#settingsDialog').open) $('#settingsDialog').close();
    if ($('#detailsDialog').open) $('#detailsDialog').close();
    $('#albumCreateResult').classList.add('hidden');
    $('#albumCreateResult').textContent = '';
    $('#albumsDialog').showModal();
    requestAnimationFrame(() => $('#albumNameInput').focus());
  } catch (error) {
    toast(error.message);
  }
}

$('#newAlbumButton').addEventListener('click', () => {
  openAlbumsManager().catch((error) => toast(error.message));
});
$('#emptyAlbumButton').addEventListener('click', () => {
  openAlbumsManager().catch((error) => toast(error.message));
});
$('#manageAlbumsButton').addEventListener('click', () => {
  openAlbumsManager().catch((error) => toast(error.message));
});
$('#createAlbumFromDetailsButton').addEventListener('click', () => {
  openAlbumsManager('details').catch((error) => toast(error.message));
});
$('#createAlbumFromBatchButton').addEventListener('click', () => {
  $('#batchAlbumsDialog').close();
  openAlbumsManager('batch').catch((error) => toast(error.message));
});

$('#albumCreateForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const albumName = $('#albumNameInput').value.trim();
  $('#albumCreateResult').classList.add('hidden');
  try {
    const data = await api('/albums', {
      method: 'POST',
      body: {
        name: $('#albumNameInput').value,
        description: $('#albumDescriptionInput').value,
      },
    });
    event.target.reset();
    await loadManagementData();
    if (state.albumCreateContext === 'details' && state.detailsImage) {
      const image = state.detailsImage;
      state.albumCreateContext = 'manager';
      $('#albumsDialog').close();
      openDetails(image);
      const createdChoice = [...document.querySelectorAll('#detailsAlbumChoices input')].find(
        (input) => input.value === data.album.id,
      );
      if (createdChoice) createdChoice.checked = true;
      toast('相册已创建并选中；保存图片详情后生效');
      return;
    }
    if (state.albumCreateContext === 'batch') {
      state.albumCreateContext = 'manager';
      $('#albumsDialog').close();
      await openBatchAlbumsDialog();
      const createdChoice = [...document.querySelectorAll('#batchAlbumChoices input')].find(
        (input) => input.value === data.album.id,
      );
      if (createdChoice) {
        createdChoice.checked = true;
        createdChoice.dispatchEvent(new Event('change', { bubbles: true }));
      }
      $('#batchAlbumsResult').textContent = `已创建并选中相册「${data.album.name}」。`;
      $('#batchAlbumsResult').classList.add('success');
      $('#batchAlbumsResult').classList.remove('hidden');
      return;
    }
    $('#albumCreateResult').textContent = `已创建相册「${data.album.name}」。当前为 0 张图片，只有在图片详情中明确勾选并保存后才会加入。`;
    $('#albumCreateResult').classList.remove('hidden');
    if (state.view === 'albums') await loadAlbumsView();
  } catch (error) {
    $('#albumCreateResult').textContent = `创建「${albumName}」失败：${error.message}`;
    $('#albumCreateResult').classList.remove('hidden');
  }
});

$('#useAutomaticCoverButton').addEventListener('click', () => {
  const albumId = state.coverAlbumId;
  if (!albumId) return;
  delete state.albumCovers[albumId];
  persistAlbumCovers();
  $('#albumCoverDialog').close();
  renderAlbumsView();
  toast('已恢复自动拼图封面');
});

$('#settingsLogoutButton').addEventListener('click', () => {
  if (!confirm('确定退出当前 ImgBed 会话？下次进入需要重新输入访问 Token。')) return;
  $('#settingsDialog').close();
  logout();
});

function setPalettePanel(open) {
  $('#palettePanel').hidden = !open;
  $('#paletteButton').setAttribute('aria-expanded', String(open));
}

$('#paletteButton').addEventListener('click', (event) => {
  event.stopPropagation();
  setPalettePanel($('#palettePanel').hidden);
});
$('#closePaletteButton').addEventListener('click', () => setPalettePanel(false));
document.querySelectorAll('.palette-swatch').forEach((swatch) => {
  swatch.addEventListener('click', async () => {
    await runViewTransition(() => applyPaletteSeed(swatch.dataset.seed), 'theme');
    toast(`已应用种子色 ${swatch.dataset.seed.toUpperCase()}`);
  });
});
$('#resetPaletteButton').addEventListener('click', async () => {
  try {
    localStorage.removeItem('imgbed_palette_seed');
  } catch {
    // Palette persistence is optional when storage is unavailable.
  }
  await runViewTransition(
    () => applyPaletteSeed(DEFAULT_PALETTE_SEED, false),
    'theme',
  );
  toast('已恢复默认配色');
});
$('#extractPaletteButton').addEventListener('click', async () => {
  const button = $('#extractPaletteButton');
  button.disabled = true;
  try {
    state.paletteSourcePage = 1;
    state.paletteSourceQuery = '';
    $('#paletteSourceSearchInput').value = '';
    await loadPaletteSources();
    $('#paletteSourceDialog').showModal();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

$('#paletteSourceSearchForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  state.paletteSourcePage = 1;
  state.paletteSourceQuery = $('#paletteSourceSearchInput').value.trim();
  try {
    await loadPaletteSources();
  } catch (error) {
    $('#paletteSourceStatus').textContent = error.message;
    $('#paletteSourceStatus').classList.remove('hidden');
  }
});
$('#paletteSourcePrevious').addEventListener('click', async () => {
  state.paletteSourcePage -= 1;
  await loadPaletteSources();
});
$('#paletteSourceNext').addEventListener('click', async () => {
  state.paletteSourcePage += 1;
  await loadPaletteSources();
});

document.querySelectorAll('[data-close]').forEach((element) => {
  element.addEventListener('click', () => $(`#${element.dataset.close}`).close());
});
document.querySelectorAll('[data-copy-target]').forEach((element) => {
  element.addEventListener('click', () => copy($(`#${element.dataset.copyTarget}`).textContent));
});
document.querySelectorAll('dialog').forEach((dialog) => {
  dialog.addEventListener('close', syncHeavyDialogScrollLock);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.menu-anchor')) {
    closeFloatingMenus();
  }
  if (
    !$('#palettePanel').hidden &&
    !$('#palettePanel').contains(event.target) &&
    !$('#paletteButton').contains(event.target)
  ) {
    setPalettePanel(false);
  }
});

document.querySelectorAll('.ripple-target').forEach(bindRipple);
document.addEventListener('keydown', (event) => {
  const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
  if (event.key === 'Escape') {
    closeFloatingMenus();
    setPalettePanel(false);
    if (!document.querySelector('dialog[open]') && state.selected.size) {
      state.selected.clear();
      state.lastSelectedIndex = null;
      render();
    }
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    event.key.toLowerCase() === 'a' &&
    !editing &&
    !document.querySelector('dialog[open]') &&
    !appView.classList.contains('hidden')
  ) {
    event.preventDefault();
    state.items.forEach((image) => state.selected.add(image.id));
    state.lastSelectedIndex = state.items.length - 1;
    render();
  }
  if (
    event.key === '/' &&
    !editing
  ) {
    event.preventDefault();
    const input = $('#searchInput');
    input.focus();
    if (!input.value) {
      input.value = '/';
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
});

state.albumCovers = storedAlbumCovers();
state.albumOrder = storedAlbumOrder();
syncSortControl();
applyTheme(storedThemeMode());
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (storedThemeMode() === 'system') {
    void runViewTransition(() => applyTheme('system'), 'theme');
  }
});
if (state.token) {
  boot().catch(() => logout(false));
}
