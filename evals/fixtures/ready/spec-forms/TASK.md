# Refund totals per day

Goal: the daily report shows refunds as their own column; a day with no refunds shows 0, and a refund split in two
counts once. Assumed: amounts are in the shop's currency.
Edits: src/report/**, test/report.test.js
Priority: high
Open: Should partial refunds count?
Answer: Yes, by their amount.
