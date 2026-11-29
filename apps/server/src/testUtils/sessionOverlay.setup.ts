// Tests must not read this machine's ~/.t3/session-rules: it would change prompts and budgets.
process.env.T3CODE_SESSION_RULES_DIR = "/nonexistent/t3-test-session-rules";
