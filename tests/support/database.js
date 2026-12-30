/**
 * Indiekit's Collection API, in memory: the part this plug-in uses. Anything
 * outside that API throws, as it does on SQLite.
 * @see {@link https://getindiekit.com/api/add-collection}
 */

const read = (doc, path) =>
  path.split(".").reduce((value, key) => value?.[key], doc);

const same = (a, b) => (a ?? null) === b;
const comparisons = {
  $lt: (a, b) => a < b,
  $lte: (a, b) => a <= b,
  $gt: (a, b) => a > b,
  $gte: (a, b) => a >= b,
};

const matches = (doc, query) =>
  Object.entries(query).every(([key, want]) => {
    if (key === "$or") return want.some((each) => matches(doc, each));
    const value = read(doc, key);
    if (want === null || typeof want !== "object") {
      return same(value, want);
    }
    return Object.entries(want).every(([operator, operand]) => {
      if (operator === "$ne") return !same(value, operand);
      if (operator === "$in") {
        assert(!operand.includes(null), "$in cannot contain null");
        return operand.some((each) => same(value, each));
      }
      if (operator === "$exists") return (value !== undefined) === operand;
      if (operator === "$type") {
        assert(operand === "string", "$type only knows string");
        return typeof value === "string";
      }
      assert(operator in comparisons, `${operator} is not in the Collection API`);
      return (
        typeof value === typeof operand && comparisons[operator](value, operand)
      );
    });
  });

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const assertStorable = (value, path = "document") => {
  assert(value !== undefined, `Cannot store undefined at ${path}`);
  if (value === null || typeof value !== "object") return;
  assert(!(value instanceof Date), `Cannot store a Date at ${path}`);
  for (const [key, each] of Object.entries(value)) {
    assertStorable(each, `${path}.${key}`);
  }
};

class Collection {
  docs = [];
  writes = 0;

  async findOne(query) {
    return this.docs.find((doc) => matches(doc, query)) ?? null;
  }

  async countDocuments(query = {}) {
    return this.docs.filter((doc) => matches(doc, query)).length;
  }

  find(query = {}, ...options) {
    assert(options.length === 0, "find() takes no options");
    let docs = this.docs.filter((doc) => matches(doc, query));
    const cursor = {
      sort(spec) {
        docs = docs.toSorted((a, b) => {
          for (const [key, direction] of Object.entries(spec)) {
            const [x, y] = [read(a, key) ?? "", read(b, key) ?? ""];
            const order = x < y ? -1 : x > y ? 1 : 0;
            if (order) return order * direction;
          }
          return 0;
        });
        return cursor;
      },
      limit: (n) => ((docs = docs.slice(0, n)), cursor),
      toArray: async () => docs.map((doc) => ({ ...doc })),
    };
    return cursor;
  }

  // Like SQLite: no `_id` is added, and none is returned
  async insertOne(doc) {
    await this.insertMany([doc]);
    return { acknowledged: true };
  }

  async insertMany(docs) {
    assert(docs.length > 0, "Nothing to insert");
    for (const doc of docs) assertStorable(doc);
    const names = [...this.docs, ...docs].map((doc) => doc.url);
    assert(new Set(names).size === names.length, "Duplicate url");
    this.writes += docs.length;
    this.docs.push(...docs);
  }

  async replaceOne(query, replacement, { upsert } = {}) {
    assertStorable(replacement);
    this.writes++;
    const index = this.docs.findIndex((doc) => matches(doc, query));
    if (index >= 0) this.docs[index] = replacement;
    else if (upsert) this.docs.push(replacement);
  }

  #update(docs, update, options) {
    assert(!options?.upsert, "upsert is not in the Collection API here");
    assert(Object.keys(update).join() === "$set", "only $set is supported");
    assertStorable(update.$set);
    this.writes += docs.length;
    for (const doc of docs) {
      for (const [path, value] of Object.entries(update.$set)) {
        const keys = path.split(".");
        const last = keys.pop();
        keys.reduce((target, key) => (target[key] ??= {}), doc)[last] = value;
      }
    }
    return { modifiedCount: docs.length };
  }

  async updateOne(query, update, options) {
    const docs = this.docs.filter((doc) => matches(doc, query)).slice(0, 1);
    return this.#update(docs, update, options);
  }

  async updateMany(query, update, options) {
    const docs = this.docs.filter((doc) => matches(doc, query));
    return this.#update(docs, update, options);
  }

  async findOneAndUpdate(query, update) {
    const doc = this.docs.find((each) => matches(each, query));
    if (doc) this.#update([doc], update);
    return doc ?? null;
  }

  async deleteOne(query) {
    const index = this.docs.findIndex((doc) => matches(doc, query));
    if (index >= 0) this.docs.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }

  async deleteMany(query) {
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matches(doc, query));
    return { deletedCount: before - this.docs.length };
  }
}

/**
 * @param {object} [seed] - Documents by collection name
 * @returns {object} Application holding the database
 */
export const createApplication = (seed = {}) => {
  const collections = new Map();
  const collection = (name) => {
    if (!collections.has(name)) collections.set(name, new Collection());
    return collections.get(name);
  };
  for (const [name, docs] of Object.entries(seed)) {
    collection(name).docs = docs.map((doc) => ({ ...doc }));
  }

  return {
    url: "https://example.com",
    collections: { get: collection },
  };
};

/**
 * Call a controller as Express would
 * @param {Function} handler - Controller
 * @param {object} application - Application
 * @param {object} [request] - Request parameters
 * @returns {Promise<object>} Response
 */
export const call = async (
  handler,
  application,
  { headers = {}, query = {}, body = {} } = {},
) => {
  const response = {
    statusCode: 200,
    headers: {},
    locals: { __: (key) => key },
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    type(value) {
      return this.set("content-type", value);
    },
    render(view, locals) {
      this.body = locals;
    },
    json(body) {
      this.body = body;
    },
    redirect(location) {
      this.statusCode = 302;
      this.set("location", location);
    },
    send(body) {
      this.body = body;
    },
  };
  const request = {
    app: { locals: { application, publication: { me: "https://example.com" } } },
    headers,
    query,
    body,
  };
  await handler(request, response, (error) => {
    throw error;
  });
  return response;
};
