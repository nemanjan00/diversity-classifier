const js = require("@eslint/js");
const globals = require("globals");
const babelParser = require("@babel/eslint-parser");

const rules = Object.assign({}, js.configs.recommended.rules, {
	indent: ["error", "tab", { SwitchCase: 1 }],
	quotes: ["error", "double", { allowTemplateLiterals: true }],
	semi: ["error", "always"],
	"no-param-reassign": "error",
	"no-trailing-spaces": "error",
	/* ESLint 8 behaviour, which this code base was written against */
	"no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
	"no-redeclare": ["error", { builtinGlobals: false }],
	/* `let x = null` before branches that all assign it is the house style */
	"no-useless-assignment": "off"
});

module.exports = [
	{
		ignores: ["node_modules/**", "coverage/**"]
	},
	{
		files: ["**/*.js"],
		languageOptions: {
			parser: babelParser,
			parserOptions: { requireConfigFile: false },
			ecmaVersion: 2022,
			sourceType: "commonjs",
			globals: Object.assign({}, globals.node, globals.jest)
		},
		rules: rules
	},
	{
		files: ["src/web/public/**/*.js"],
		languageOptions: {
			sourceType: "module",
			globals: globals.browser
		}
	}
];
