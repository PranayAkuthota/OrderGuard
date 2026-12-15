/**
 * Create a lightweight Express-compatible mock response object for controller unit tests.
 */
function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

/**
 * Create a chainable Mongoose-like query stub supporting .populate(), .sort(), .skip(), .limit(), .session().
 */
function createQueryStub(result) {
  const query = {
    populate() {
      return query;
    },
    sort() {
      return query;
    },
    skip() {
      return query;
    },
    limit() {
      return query;
    },
    session() {
      return query;
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    }
  };
  return query;
}

module.exports = {
  createMockRes,
  createQueryStub
};

