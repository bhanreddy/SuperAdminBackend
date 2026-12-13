// @ts-check
/* eslint-env browser */
(() => {
  const query = new URLSearchParams(location.search);
  const native = query.get('host') === 'native';
  const parentOrigin = query.get('parent');
  const embedded = Boolean(native || parentOrigin);
  if (!embedded) return;

  const pending = new Map();
  let sequence = 0;
  function receive(reply) {
    if (reply?.channel !== 'nexsyrus-revenue' || reply.kind !== 'result') return;
    const finish = pending.get(reply.id);
    if (finish) finish(reply);
  }
  if (native) {
    window.addEventListener('nexsyrus-revenue-result', (event) =>
      receive(/** @type {CustomEvent} */ (event).detail)
    );
  } else {
    window.addEventListener('message', (event) => {
      if (event.source === window.parent && event.origin === parentOrigin) receive(event.data);
    });
  }

  function request(kind, payload) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const message = { channel: 'nexsyrus-revenue', kind, id, payload };
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('SuperAdmin did not respond. Refresh the workspace and retry.'));
      }, 65000);
      pending.set(id, (reply) => {
        clearTimeout(timeout);
        pending.delete(id);
        if (reply.ok) resolve(reply.data);
        else reject(Object.assign(new Error(reply.error), { status: reply.status }));
      });
      try {
        if (native) window['ReactNativeWebView'].postMessage(JSON.stringify(message));
        else window.parent.postMessage(message, parentOrigin);
      } catch (error) {
        clearTimeout(timeout);
        pending.delete(id);
        reject(error);
      }
    });
  }

  document.documentElement.classList.add('embedded');
  window['RevenueHost'] = { native, request };
})();
