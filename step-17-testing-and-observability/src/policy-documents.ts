/**
 * The two demo sales policies and the product descriptions that `npm run
 * embed` loads. Each rule is one passage, stored with the exact document name
 * and line number so a search can cite where an answer came from.
 *
 * Keep the rules short and numbered. `splitNumberedRules` is also the parser
 * the admin `add_policy_document` tool will use, so it rejects text that does
 * not follow the same shape.
 */

export interface PolicyRule {
  line: number;
  text: string;
}

export interface PolicyProduct {
  productId: string;
  name: string;
  categoryId: string;
  categoryName: string;
  listPrice: number;
  description: string;
}

export interface PolicyDocumentFixture {
  document: string;
  content: string;
}

export const MAX_POLICY_RULES = 200;
export const MAX_POLICY_RULE_LENGTH = 2000;

/**
 * Parses a document of numbered rules, one rule per line, for example:
 *
 *   1. Discounts: ...
 *   2. Returns: ...
 *
 * The leading number becomes the citation line, not the position in the file,
 * so inserting a rule does not silently renumber the others.
 */
export function splitNumberedRules(content: string): PolicyRule[] {
  if (typeof content !== "string" || content.trim() === "") {
    throw new Error("A policy document needs numbered rules.");
  }

  const rules: PolicyRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;

    const match = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (!match) {
      throw new Error(
        `Every rule must start with a number, like "1. ...": ${line}`,
      );
    }

    const number = Number(match[1]);
    const text = match[2].trim();
    if (!Number.isInteger(number) || number <= 0) {
      throw new Error(`Rule numbers must be positive integers: ${line}`);
    }
    if (text.length > MAX_POLICY_RULE_LENGTH) {
      throw new Error(
        `Rule ${number} is too long (${text.length} characters; the limit is ${MAX_POLICY_RULE_LENGTH}).`,
      );
    }
    if (rules.some((rule) => rule.line === number)) {
      throw new Error(`Rule ${number} appears more than once.`);
    }

    rules.push({ line: number, text });
    if (rules.length > MAX_POLICY_RULES) {
      throw new Error(
        `A policy document can have at most ${MAX_POLICY_RULES} rules.`,
      );
    }
  }

  if (rules.length === 0) {
    throw new Error("A policy document needs at least one numbered rule.");
  }

  return rules.sort((left, right) => left.line - right.line);
}

// Company A is the shared-tier company: it allows a larger discount and longer
// credit terms. Company B is the dedicated-tier company: a smaller discount and
// stricter returns. The difference lets a cross-tenant test prove that the same
// question gets each company's own rule.
export const COMPANY_A_POLICY: PolicyDocumentFixture = {
  document: "Company A Sales Policy",
  content: `1. Discounts: Sales reps may offer up to 15% off list price without approval. Anything above 15% needs a manager's written approval.
2. Returns: Customers may return unopened items within 30 days with a receipt. Opened items can be exchanged only if they are defective.
3. Credit terms: Approved business accounts pay net 30 from the invoice date. Accounts more than 15 days overdue are put on hold.
4. Cold storage: Cold-chain products must ship in insulated packaging and stay between 2 and 8 degrees Celsius.`,
};

export const COMPANY_B_POLICY: PolicyDocumentFixture = {
  document: "Company B Sales Policy",
  content: `1. Discounts: Sales reps may offer up to 5% off list price without approval. Anything above 5% needs a manager's written approval.
2. Returns: Customers may return unopened items within 14 days with a receipt. Opened items cannot be returned.
3. Credit terms: Approved business accounts pay net 45 from the invoice date. Accounts more than 30 days overdue are put on hold.
4. Cold storage: Cold-chain products must travel in a chilled insulated box and be stored at or below 8 degrees Celsius.`,
};

export const COLD_STORAGE_CATEGORY_ID = "CAT-COLD";
export const COLD_STORAGE_CATEGORY_NAME = "Cold Storage";

// New products that make "something for keeping vaccines cold" a real search.
// The script upserts them for each company, so rerunning it is safe.
export const COLD_STORAGE_PRODUCTS: readonly PolicyProduct[] = [
  {
    productId: "P-901",
    name: "Vaccine Refrigerator",
    categoryId: COLD_STORAGE_CATEGORY_ID,
    categoryName: COLD_STORAGE_CATEGORY_NAME,
    listPrice: 1850,
    description:
      "A purpose-built refrigerator that keeps vaccines and other cold-chain medicines at a steady 2 to 8 degrees Celsius.",
  },
  {
    productId: "P-902",
    name: "Insulated Shipping Box",
    categoryId: COLD_STORAGE_CATEGORY_ID,
    categoryName: COLD_STORAGE_CATEGORY_NAME,
    listPrice: 45,
    description:
      "A reusable insulated box with gel packs that keeps temperature-sensitive goods cold during delivery.",
  },
  {
    productId: "P-903",
    name: "Chest Freezer",
    categoryId: COLD_STORAGE_CATEGORY_ID,
    categoryName: COLD_STORAGE_CATEGORY_NAME,
    listPrice: 620,
    description:
      "A deep chest freezer for bulk frozen goods, with a lockable lid and low energy use.",
  },
];

// Descriptions for the products the step 5 demo seed already created. The
// script updates a row only when that product exists for the company.
export const CATALOG_DESCRIPTIONS: ReadonlyArray<{
  name: string;
  description: string;
}> = [
  {
    name: "Standing Desk",
    description: "A height-adjustable standing desk for office work.",
  },
  {
    name: "Office Chair",
    description:
      "An ergonomic office chair with adjustable height and back support.",
  },
  {
    name: "Desk Lamp",
    description: "A compact LED desk lamp for focused work.",
  },
  {
    name: "Whiteboard",
    description: "A wall-mounted whiteboard for planning and meetings.",
  },
  {
    name: "Notebook",
    description: "A ruled paper notebook for everyday notes.",
  },
  {
    name: "Pens (12-pack)",
    description: "A twelve-pack of ballpoint pens for everyday writing.",
  },
  {
    name: "Filing Cabinet",
    description: "A lockable filing cabinet for keeping paper records.",
  },
  {
    name: "Monitor Stand",
    description: "A monitor stand that raises the screen to eye level.",
  },
  {
    name: "Wireless Keyboard",
    description: "A wireless keyboard for a tidy desk.",
  },
  {
    name: "Wireless Mouse",
    description: "A wireless mouse with a scroll wheel.",
  },
];
