'use strict';

// Logs each key once, with a bounded memory: the set is cleared when it grows past `limit`, so a flow that
// produces unbounded distinct keys repeats a warning instead of leaking memory.
function createWarnOnce(warn, limit) {
  const warned = new Set();
  return (key, message) => {
    if (warned.has(key)) return false;
    if (warned.size >= limit) warned.clear();
    warned.add(key);
    warn(message, { key });
    return true;
  };
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

module.exports = { createWarnOnce, describeError };
