// Runs the sends to one destination (a conversation, a channel or a person)
// one at a time, in the order they arrive, and waits `cooldownMs` after each
// attempt before the next one starts. A send's own retry stays inside its
// turn. The cooldown does not delay the send that just ended: its caller gets
// the result at once.
export const createDestinationQueue = ({ cooldownMs, pause }) => {
  const pending = new Map();
  return (destination, send) => {
    const previous = pending.get(destination);
    const current = (async () => {
      if (previous) await previous;
      return send();
    })();
    const cooldown = current.catch(() => {}).then(() => pause(cooldownMs));
    pending.set(destination, cooldown);
    void cooldown.then(() => {
      if (pending.get(destination) === cooldown) pending.delete(destination);
    });
    return current;
  };
};
