// 只追加的内存事件存储。
// 与 docs/message-contract.md 的约定一致：同一 messageId 重复到达时，
// 不产生第二份事实，返回首次入库的事件。
export class EventStore {
  #events = [];
  #messageIndex = new Map();

  append(event) {
    if (event.messageId && this.#messageIndex.has(event.messageId)) {
      const eventId = this.#messageIndex.get(event.messageId);
      return { duplicate: true, event: this.#events.find((item) => item.eventId === eventId) };
    }
    const eventId = `evt-${String(this.#events.length + 1).padStart(4, "0")}`;
    const stored = { eventId, ...event };
    this.#events.push(stored);
    if (event.messageId) this.#messageIndex.set(event.messageId, eventId);
    return { duplicate: false, event: stored };
  }

  hasMessage(messageId) {
    return this.#messageIndex.has(messageId);
  }

  eventByMessage(messageId) {
    const eventId = this.#messageIndex.get(messageId);
    return this.#events.find((item) => item.eventId === eventId) ?? null;
  }

  events() {
    return [...this.#events];
  }
}
