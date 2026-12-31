/** What the caller gets instead of an answer. `cause` is only for the log, and never has what a service or a person wrote. */
export class Refused extends Error {
  constructor(status, error, cause = undefined) {
    super(error);
    Object.assign(this, { status, answer: { error }, cause });
  }

  /** For the log. */
  get note() {
    return this.cause ? `${this.answer.error}: ${this.cause}` : this.answer.error;
  }
}
