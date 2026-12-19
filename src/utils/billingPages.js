// PostgREST can cap responses below the requested range. Count the first
// page and advance by the actual number returned, always in unique key order.
async function billingPages(query, orderBy, signal) {
  const rows = [];
  let total;
  do {
    const { data, count, error } = await query(rows.length ? {} : { count: 'exact' })
      .order(orderBy).range(rows.length, rows.length + 499).abortSignal(signal);
    if (error) throw error;
    if (total === undefined) {
      if (count == null) throw new Error('Missing client count');
      total = count;
    }
    if (!data?.length && rows.length < total) throw new Error('Incomplete billing result');
    rows.push(...data);
  } while (rows.length < total);
  return rows;
}

module.exports = { billingPages };
