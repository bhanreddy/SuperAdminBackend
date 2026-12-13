// @ts-check
/* eslint-env browser */
const form = document.querySelector('form');
form.onsubmit = async (e) => {
  e.preventDefault();
  const tracking = Object.fromEntries(
    [...new URLSearchParams(location.search)].filter(([key]) =>
      [
        'campaign',
        'utm_campaign',
        'utm_term',
        'utm_content',
        'utm_source',
        'utm_medium',
        'click_id',
        'ad_id',
        'gclid',
      ].includes(key)
    )
  );
  const body = {
    ...tracking,
    click_id: tracking.gclid || tracking.click_id,
    ...Object.fromEntries(new FormData(form)),
    adult: form.adult.checked,
    permission: form.permission.checked,
    op: 'lead',
  };
  const status = form.querySelector('p');
  try {
    const response = await fetch('/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    status.textContent = result.ok
      ? 'Request recorded in the local preview. No email was sent.'
      : result.error;
    if (result.ok) form.reset();
  } catch {
    status.textContent = 'Preview unavailable. Try again later.';
  }
};
