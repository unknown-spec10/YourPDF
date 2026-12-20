import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const INTERACTIVE_TAGS = new Set(["input", "textarea", "select", "button", "a"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
]);
const OUTLINE_NONE_RE = /(?:^|\s)(?:(?:focus|focus-visible):)?outline-none!?(?=\s|$)/;
const VISIBLE_RING_RE =
  /(?:^|\s)(?:focus-ring(?:-inset)?|(?:focus|focus-visible):ring(?:-(?:[1-9]\d*|\[[^\]]+\]))?|focus-visible:outline-[1-9]\d*)(?=\s|$)/;
const FOCUS_WITHIN_RING_RE =
  /(?:^|\s)focus-within:ring(?:-(?:[1-9]\d*|\[[^\]]+\]))?(?=\s|$)/;

function collectStrings(node) {
  if (!node) return [];
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? [node.value] : [];
    case "TemplateLiteral":
      return [
        ...node.quasis.map((q) => q.value.raw),
        ...node.expressions.flatMap(collectStrings),
      ];
    case "JSXExpressionContainer":
      return collectStrings(node.expression);
    case "ConditionalExpression":
      return [
        ...collectStrings(node.consequent),
        ...collectStrings(node.alternate),
      ];
    case "LogicalExpression":
    case "BinaryExpression":
      return [...collectStrings(node.left), ...collectStrings(node.right)];
    case "CallExpression":
      return node.arguments.flatMap(collectStrings);
    case "ArrayExpression":
      return node.elements.flatMap(collectStrings);
    default:
      return [];
  }
}

function getJsxAttr(openingElement, name) {
  return openingElement.attributes.find(
    (attr) => attr.type === "JSXAttribute" && attr.name?.name === name,
  );
}

function getNumericTabIndex(openingElement) {
  const attr = getJsxAttr(openingElement, "tabIndex");
  if (!attr || !attr.value) return null;
  if (attr.value.type === "Literal") {
    const parsed = Number(attr.value.value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = attr.value.expression;
    if (expr.type === "Literal" && typeof expr.value === "number") {
      return expr.value;
    }
    if (
      expr.type === "UnaryExpression" &&
      expr.operator === "-" &&
      expr.argument.type === "Literal" &&
      typeof expr.argument.value === "number"
    ) {
      return -expr.argument.value;
    }
  }
  return null;
}

function getClassNameText(openingElement) {
  const attr = getJsxAttr(openingElement, "className");
  if (!attr || !attr.value) return "";
  return collectStrings(attr.value).join(" ");
}

function hasFocusWithinRingAncestor(jsxElement) {
  let curr = jsxElement.parent;
  while (curr) {
    if (curr.type === "JSXElement") {
      const ancestorClass = getClassNameText(curr.openingElement);
      if (FOCUS_WITHIN_RING_RE.test(ancestorClass)) {
        return true;
      }
    }
    curr = curr.parent;
  }
  return false;
}

const yourpdfPlugin = {
  rules: {
    "no-ringless-outline-none": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow outline-none on interactive controls without a paired focus ring or focus-within wrapper.",
        },
        schema: [],
        messages: {
          ringlessOutlineNone:
            "Interactive control suppresses focus outline with 'outline-none' without a paired focus ring (use 'focus-ring', 'focus-ring-inset', a 'focus-visible:ring-2' / 'focus-visible:outline-2' indicator, or a 'focus-within:ring-2' wrapper).",
        },
      },
      create(context) {
        return {
          JSXElement(node) {
            const opening = node.openingElement;
            const tagName =
              opening.name.type === "JSXIdentifier" ? opening.name.name : null;
            const tabIndex = getNumericTabIndex(opening);
            if (tabIndex === -1) return;

            const roleAttr = getJsxAttr(opening, "role");
            const roleVal =
              roleAttr?.value?.type === "Literal" ? roleAttr.value.value : null;

            const isInteractive =
              (tagName && INTERACTIVE_TAGS.has(tagName)) ||
              tabIndex === 0 ||
              (typeof roleVal === "string" && INTERACTIVE_ROLES.has(roleVal));

            if (!isInteractive) return;

            const classText = getClassNameText(opening);
            if (!OUTLINE_NONE_RE.test(classText)) return;
            if (VISIBLE_RING_RE.test(classText)) return;
            if (hasFocusWithinRingAncestor(node)) return;

            const classAttr = getJsxAttr(opening, "className");
            context.report({
              node: classAttr ?? opening,
              messageId: "ringlessOutlineNone",
            });
          },
        };
      },
    },
  },
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    plugins: {
      yourpdf: yourpdfPlugin,
    },
    rules: {
      "yourpdf/no-ringless-outline-none": "error",
      "react-hooks/set-state-in-effect": "off",
      "@typescript-eslint/no-explicit-any": "off",
      // Static imports only: a dynamic import('next/link') would bypass this rule;
      // treat that as a code-review catch, not a silent path back to prefetching.
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "next/link",
              message:
                "Import AppLink from '@/components/AppLink' instead of 'next/link' so prefetching stays disabled by default.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/components/AppLink.tsx",
      "src/**/__tests__/**/*.{ts,tsx}",
      "src/**/*.test.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated by scripts/copy-pdf-worker.mjs from pdfjs-dist.
    "public/pdf.worker.min.mjs",
  ]),
]);

export default eslintConfig;
