/** What the caller gets instead of an answer. `cause` is only for the log. */
export class Refused extends Error {
  constructor(status, error, more = {}, cause = undefined) {
    super(error);
    Object.assign(this, { status, answer: { error, ...more }, cause });
  }
}
