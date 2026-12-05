export function navigate(path) {
  const target = path.startsWith('#') ? path : `#${path}`;
  if (location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = target;
  }
}

export function parseRoute(hash = location.hash) {
  const raw = String(hash || '').replace(/^#/, '') || '/library';
  const [pathPart, queryPart = ''] = raw.split('?');
  const segments = pathPart.split('/').filter(Boolean);
  const name = segments[0] || 'library';
  const params = {};
  if (name === 'media' || name === 'play') params.id = segments[1] || '';
  const query = new URLSearchParams(queryPart);
  for (const [key, value] of query) params[key] = value;
  return { name, segments, params, path: pathPart };
}

export function routeHref(name, id = '') {
  if (name === 'media' || name === 'play') return `#/${name}/${id}`;
  return `#/${name}`;
}

/** 重新渲染当前路由（会先执行上一页面的 cleanup，避免监听器泄漏）。 */
export function refreshRoute() {
  window.dispatchEvent(new CustomEvent('zhenku:refresh-route'));
}
