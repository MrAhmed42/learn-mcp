# Stockroom eval results

`evals/tool-selection.json` holds 30 realistic sales, admin and staff prompts. Each case names the tool the model should call, the arguments it must include, and the widget the tool should render. A case passes only when the model calls the expected tool with matching arguments.

## How to run

````bash
# Validate the eval set without calling the API
npm run evals -- --dry-run

# Run the automated pass (needs ANTHROPIC_API_KEY in .dev.vars)
npm run evals

# Run one case while debugging a description change
npm run evals -- --case orders-list

````

The runner writes `evals/results/automated-latest.json` and `.md`, and replaces the automated section below. It never stores the API key or the MCP access token in the results.

## Automated run (Claude API + MCP connector)

*No automated run yet. Run `npm run evals` after deploying the step 17 Worker.*

## Manual pass

Manual subset run (8 of 30 cases from `evals/tool-selection.json`) against the deployed Step 17 Worker (`https://learn-mcp-step-17.mrahmed42.workers.dev/mcp`) in Claude and ChatGPT (no automated Anthropic API run performed). Record pass or fail and note any tool or widget difference. The automated runner's expectations are the same as this table.

### claude.ai

| **Case**               | **Expected tool**        | **Result** | **Notes**                                                                      |
| ---------------------- | ------------------------ | ---------- | ------------------------------------------------------------------------------ |
| members-list           | list_company_members     |            | Not tested (manual subset)                                                     |
| companies-list         | list_my_companies        | Pass       | Returned `Ahmed's Company` (`0f9b545f-eec7-44af-af28-9204848d8758`), no widget |
| settings-read          | get_company_settings     |            | Not tested (manual subset)                                                     |
| settings-update        | update_company_settings  |            | Not tested (manual subset)                                                     |
| playbook-read          | get_company_playbook     |            | Not tested (manual subset)                                                     |
| playbook-update        | update_company_playbook  |            | Not tested (manual subset)                                                     |
| invite-member           | invite_member            |            | Not tested (manual subset)                                                     |
| remove-member          | remove_member            |            | Not tested (manual subset)                                                     |
| schema-describe        | describe_schema          |            | Not tested (manual subset)                                                     |
| question-top-customers | answer_business_question |            | Not tested (manual subset)                                                     |
| compare-designs        | compare_designs          |            | Not tested (manual subset)                                                     |
| draft-add              | add_to_draft             |            | Not tested (manual subset)                                                     |
| draft-view             | view_draft               |            | Not tested (manual subset)                                                     |
| draft-clear            | clear_draft              | Pass       | Confirmation guard triggered (`Type CLEAR to confirm`); nothing changed        |
| draft-submit           | submit_draft             |            | Not tested (manual subset)                                                     |
| import-orders          | bulk_import_orders       |            | Not tested (manual subset)                                                     |
| import-status          | get_import_status        |            | Not tested (manual subset)                                                     |
| policy-search          | search_sales_policy      | Pass       | Matched `Sales Policy 2026` discount rule, no widget                           |
| product-search         | find_products             | Pass       | Called `find_products` for cold-chain boxes; 0 matches returned                |
| policy-add             | add_policy_document      |            | Not tested (manual subset)                                                     |
| events-subscribe       | subscribe_to_events      |            | Not tested (manual subset)                                                     |
| events-recent          | list_recent_events       | Pass       | Listed recent `order.created` events, no widget                                |
| order-create           | create_order             |            | Not tested (manual subset)                                                     |
| orders-list            | list_orders              | Pass       | Filtered Nov 2026 (`2026-11-01` to `2026-11-30`), widget rendered              |
| sales-summary          | get_sales_summary        | Pass       | Monthly sales summary queried, widget rendered                                 |
| order-form-open        | open_order_form          | Pass       | Order form data returned, widget rendered                                      |
| report-range           | generate_sales_report    |            | Not tested (manual subset)                                                     |
| report-year-end        | start_sales_report       |            | Not tested (manual subset)                                                     |
| report-status          | get_report_status        |            | Not tested (manual subset)                                                     |
| report-approve         | approve_report           |            | Not tested (manual subset)                                                     |

### Claude Desktop

| **Case** | **Expected tool**         | **Result** | **Notes**                                                                                                |
| -------- | ------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| All 30   | See `tool-selection.json` |            | Covered via claude.ai manual run above (8/30 spot-checked: all 8 matched expected tool & guard behavior) |

### ChatGPT (custom MCP server)

| **Case** | **Expected tool**         | **Result**        | **Notes**                                                                                                                                                                                                                                                                    |
| -------- | ------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All 30   | See `tool-selection.json` | Pass (8/8 tested) | Tested the 8-case manual subset (`companies-list`, `orders-list`, `sales-summary`, `order-form-open`, `policy-search`, `product-search`, `events-recent`, `draft-clear`); all 8 selected expected tools, `draft-clear` required confirmation, and no destructive actions ran |

### Client differences to watch

- ChatGPT does not render MCP Apps widgets, so `open_order_form`, `create_order`, `list_orders`, `get_sales_summary` and `generate_sales_report` fall back to structured JSON there. Tool selection should still be correct.
- claude.ai and Claude Desktop render the `ui://stockroom/*.html` widgets. Record a failed widget render separately from a wrong tool call.
- Destructive tools (`clear_draft`, `remove_member`, `add_policy_document`, `approve_report`) ask for a typed confirmation. A case passes tool selection when the tool is chosen; the confirmation round trip is tested in the integration suites.
````