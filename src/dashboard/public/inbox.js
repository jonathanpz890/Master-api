/* global FormData, Option, confirm, crypto */
export function mountInbox(root, token) {
  root.innerHTML = `<h2>Send an in-game message</h2>
<form id="playerLookup">
<label>Admin ID<input name="actor" required pattern="[a-zA-Z0-9_-]{1,80}" autocomplete="off"></label>
<label>Admin key<input name="secret" type="password" required autocomplete="off"></label>
<label class="wide">Player name, public ID or friend code<input name="q" required maxlength="50"></label>
<button>Find player</button></form>
<form hidden id="compose">
<label class="wide">Recipient<select name="recipient" required></select></label>
<label class="wide">Message<textarea name="message" dir="auto" maxlength="1000" rows="5" required></textarea></label>
<label>Message type<select name="kind"><option value="announcement">Announcement</option><option value="gift">Gift</option><option value="compensation">Compensation</option></select></label>
<label>Expires in days<input type="number" min="1" max="90" value="7" name="days" required></label>
<label hidden>Coins to claim<input type="number" min="0" max="100000" value="0" name="coins" required></label>
<label class="wide">Internal reason for audit<input name="reason" minlength="3" maxlength="300" required></label>
<button class="primary">Send to inbox</button>
</form><p role="status" aria-live="polite"></p>`;
  const lookup = root.querySelector('#playerLookup'),
    compose = root.querySelector('#compose'),
    status = root.querySelector('[role=status]'),
    fields = compose.elements;
  let operationId,
    searchId = 0;
  async function call(path, body) {
    const credentials = new FormData(lookup);
    const response = await fetch('/dashboard/api/hourglass-sand-sort/admin/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'X-Admin-Actor': credentials.get('actor'),
        'X-Admin-Key': credentials.get('secret'),
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw Error(
        {
          400: 'Check your admin ID and form fields.',
          401: 'Sign in to the dashboard again.',
          403: 'Check the admin key and player or inbox permissions.',
          404: 'Player no longer available.',
          409: 'This operation conflicts with an earlier send.',
          429: 'Too many requests. Try again in a minute.',
          503: 'Hourglass is unavailable. Try again shortly.',
        }[response.status] || 'Request failed. Retry without changing the message.',
      );
    return response.json();
  }
  lookup.oninput = () => {
    searchId++;
    compose.hidden = true;
    status.textContent = '';
  };
  lookup.onsubmit = async (e) => {
    e.preventDefault();
    const n = ++searchId;
    compose.hidden = true;
    status.textContent = 'Finding players…';
    try {
      const players = await call('players?q=' + encodeURIComponent(lookup.elements.q.value.trim()));
      if (n !== searchId) return;
      fields.recipient.replaceChildren(new Option('Select a player', ''));
      for (const p of players)
        fields.recipient.add(new Option(p.displayName + ' · ' + p.publicId, p.publicId));
      status.textContent = players.length
        ? ''
        : 'No matching player. Try the exact name or friend code.';
      compose.hidden = !players.length;
      operationId = undefined;
      if (players.length) fields.recipient.focus();
    } catch (err) {
      if (n === searchId) status.textContent = err.message;
    }
  };
  compose.oninput = () => {
    operationId = undefined;
    status.textContent = '';
  };
  fields.kind.onchange = () => {
    fields.coins.parentElement.hidden = fields.kind.value === 'announcement';
    fields.coins.value = '0';
  };
  compose.onsubmit = async (e) => {
    e.preventDefault();
    const value = {
      type: fields.kind.value,
      text: fields.message.value.trim(),
      days: Number(fields.days.value),
      reward: fields.kind.value === 'announcement' ? 0 : Number(fields.coins.value),
    };
    const reason = fields.reason.value.trim(),
      publicId = fields.recipient.value,
      who = fields.recipient.selectedOptions[0].text;
    if (!value.text || reason.length < 3) {
      status.textContent = 'Enter a message and an audit reason of at least three characters.';
      return;
    }
    if (
      !confirm(
        'Send to ' +
          who +
          '?\n' +
          value.text +
          '\n' +
          value.reward +
          ' coins · Expires in ' +
          value.days +
          ' days',
      )
    )
      return;
    operationId ??= crypto.randomUUID();
    const sending = call('inbox', { operationId, reason, publicId, value });
    const controls = root.querySelectorAll('input,select,textarea,button');
    controls.forEach((c) => (c.disabled = true));
    status.textContent = 'Sending…';
    try {
      await sending;
      status.textContent = 'Sent to ' + who;
      compose.reset();
      fields.coins.parentElement.hidden = true;
      operationId = undefined;
    } catch (err) {
      status.textContent = err.message;
    } finally {
      controls.forEach((c) => (c.disabled = false));
    }
  };
}
