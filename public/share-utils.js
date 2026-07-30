export function canonicalShareUrl(locationLike) {
  return `${locationLike.origin}${locationLike.pathname}`;
}

export async function copyShareLink(locationLike, dependencies = {}) {
  const url = canonicalShareUrl(locationLike);
  const clipboard = dependencies.clipboard || globalThis.navigator?.clipboard;
  try {
    if (clipboard?.writeText) {
      await clipboard.writeText(url);
      return true;
    }
  } catch {
    // Fall through to the text-area compatibility path.
  }

  const documentLike = dependencies.document || globalThis.document;
  if (!documentLike?.body || !documentLike.createElement || !documentLike.execCommand) return false;
  try {
    const input = documentLike.createElement('textarea');
    input.value = url;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    documentLike.body.append(input);
    input.select();
    const copied = documentLike.execCommand('copy');
    input.remove();
    return copied;
  } catch {
    return false;
  }
}
