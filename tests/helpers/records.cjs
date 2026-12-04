const clone = value => value === null || typeof value !== 'object' || typeof value.toDate === 'function' || value.constructor?.name?.endsWith('Transform') ? value : Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
const field = (value, path) => path.split('.').reduce((current, key) => current?.[key], value);

function mockRecords() {
  const records = new Map();
  const commits = [];
  let sequence = 0, transactions = 0, tail = Promise.resolve();
  const db = {
    failAt: 0, beforeTransaction: null, records, commits,
    seed(collection, id, data) { records.set(`${collection}/${id}`, clone(data)); },
    read(collection, id) { return clone(records.get(`${collection}/${id}`)); },
    all(collection) { return [...records].filter(([key]) => key.startsWith(collection + '/')).map(([path, data]) => ({ id: path.slice(collection.length + 1), ...clone(data) })); },
    collection(name) {
      const query = (filters = [], order, count) => ({
        name, doc(id = `auto-${++sequence}`) { return ref(name, id); },
        where(path, op, expected) { return query([...filters, [path, op, expected]], order, count); },
        orderBy(path, direction) { return query(filters, [path, direction], count); },
        limit(value) { return query(filters, order, value); },
        async get() {
          let docs = [...records.keys()].filter(path => path.startsWith(name + '/')).map(path => snapshot(ref(name, path.slice(name.length + 1))));
          docs = docs.filter(doc => filters.every(([path, op, expected]) => op === 'in' ? expected.includes(field(doc.data(), path)) : field(doc.data(), path) === expected));
          if (order) docs.sort((a, b) => (field(a.data(), order[0]) - field(b.data(), order[0])) * (order[1] === 'desc' ? -1 : 1));
          if (count) docs = docs.slice(0, count);
          return { docs, empty: !docs.length };
        },
        onSnapshot(callback) { void this.get().then(callback); return () => {}; }
      });
      return query();
    },
    runTransaction(run) {
      const current = tail.then(async () => {
        transactions++;
        if (db.beforeTransaction) { const hook = db.beforeTransaction; db.beforeTransaction = null; await hook(); }
        const writes = []; let written = false;
        const transaction = {
          now: require('../../dist/storage/values').Timestamp.now(),
          connection: { async execute() { return [[{ revision: 0 }]]; } },
          async get(reference) { if (written) throw new Error('Transaction read after write'); return reference.path ? snapshot(reference) : reference.get(); },
          set(reference, data, options) { written = true; writes.push({ reference, data, merge: options?.merge }); },
          update(reference, data) { written = true; writes.push({ reference, data, merge: true, update: true }); },
          delete(reference) { written = true; writes.push({ reference, delete: true }); }
        };
        const result = await run(transaction);
        if (db.failAt === transactions) throw new Error('Injected commit failure');
        for (const write of writes) apply(write);
        commits.push(writes);
        return result;
      });
      tail = current.catch(() => {});
      return current;
    }
  };
  function ref(name, id) {
    return { name, id, path: `${name}/${id}`, async get() { return snapshot(this); },
      async set(data, options) { apply({ reference: this, data, merge: options?.merge }); },
      async update(data) { apply({ reference: this, data, merge: true, update: true }); },
      async delete() { records.delete(this.path); } };
  }
  function snapshot(reference) {
    return { id: reference.id, ref: reference, exists: records.has(reference.path), data: () => clone(records.get(reference.path)) };
  }
  function apply(write) {
    const path = write.reference.path;
    if (write.delete) { records.delete(path); return; }
    if (write.update && !records.has(path)) throw new Error('Update of missing document');
    const data = write.merge ? clone(records.get(path) || {}) : {};
    for (const [key, value] of Object.entries(write.data)) {
      const parts = key.split('.'); const leaf = parts.pop(); let target = data;
      for (const part of parts) { target[part] ||= {}; target = target[part]; }
      const kind = value?.$op ?? value?.constructor?.name;
      if (kind === 'delete' || kind === 'DeleteTransform') delete target[leaf];
      else if (kind === 'union' || kind === 'ArrayUnionTransform') target[leaf] = [...(target[leaf] || []), ...clone(value.values || value.elements)];
      else if (kind === 'now' || kind === 'ServerTimestampTransform') target[leaf] = new Date();
      else { if (value === undefined) throw new Error('Undefined record field'); target[leaf] = clone(value); }
    }
    records.set(path, data);
  }
  return db;
}
module.exports = { mockRecords };
