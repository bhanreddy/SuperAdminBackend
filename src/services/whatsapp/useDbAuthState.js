// No filesystem state. Keys are written in one transaction per Signal batch.
async function useDbAuthState(sql, { sessionId = 'default', owner, baileys } = {}) {
  const { BufferJSON, initAuthCreds, proto } = baileys || (await import('@whiskeysockets/baileys'));
  const encode = (value) => JSON.stringify(value, BufferJSON.replacer);
  const decode = (data) => JSON.parse(data, BufferJSON.reviver);
  const [saved] = await sql`SELECT data FROM whatsapp_auth_state WHERE session_id=${sessionId} AND key_id='creds'`;
  const creds = saved ? decode(saved.data) : initAuthCreds();
  let closed = false;
  let tail = Promise.resolve();

  function write(changes) {
    if (closed) return Promise.resolve();
    const operation = tail.then(() =>
      sql.begin(async (tx) => {
        if (owner) {
          const [valid] = await tx`SELECT singleton FROM whatsapp_runtime
          WHERE owner_id=${owner} AND lease_until>now() FOR SHARE`;
          if (!valid) throw new Error('WhatsApp lease expired');
        }
        const remove = [],
          rows = [];
        for (const [key, data] of changes) {
          if (data == null) remove.push(key);
          else rows.push({ session_id: sessionId, key_id: key, data });
        }
        if (remove.length)
          await tx`DELETE FROM whatsapp_auth_state WHERE session_id=${sessionId} AND key_id IN ${tx(remove)}`;
        if (rows.length)
          await tx`INSERT INTO whatsapp_auth_state ${tx(rows)}
        ON CONFLICT (session_id,key_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`;
      })
    );
    tail = operation.catch(() => {});
    return operation;
  }

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      await tail;
      const prefix = type + '-';
      const rows = await sql`SELECT key_id,data FROM whatsapp_auth_state WHERE session_id=${sessionId}
        AND key_id IN ${sql(ids.map((id) => prefix + id))}`;
      const result = Object.create(null);
      for (const row of rows) {
        const value = decode(row.data);
        result[row.key_id.slice(prefix.length)] =
          type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
      }
      return result;
    },
    async set(batch) {
      const changes = [];
      for (const [type, records] of Object.entries(batch)) {
        for (const [id, value] of Object.entries(records)) {
          changes.push([type + '-' + id, value == null ? null : encode(value)]);
        }
      }
      if (changes.length) await write(changes);
    },
    async *listIds(type) {
      await tail;
      const prefix = type + '-';
      const rows = await sql`SELECT key_id FROM whatsapp_auth_state WHERE session_id=${sessionId}
        AND starts_with(key_id,${prefix})`;
      for (const { key_id } of rows) {
        if (type === 'sender-key' && key_id.startsWith('sender-key-memory-')) continue;
        yield key_id.slice(prefix.length);
      }
    },
  };

  return {
    state: { creds, keys },
    saveCreds(update = {}) {
      Object.assign(creds, update);
      return write([['creds', encode(creds)]]);
    },
    async close() {
      closed = true;
      await tail;
    },
  };
}

module.exports = { useDbAuthState };
