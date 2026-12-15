# Architecture

Replace this document with the project's objective, component boundaries and shared contracts.
Agree on input, output, errors, and compatibility before launching workers.
Record the approved test command and the acceptance criteria for integration.

| Component | Default owner | Contract |
| --- | --- | --- |
| src/backend | Backend | Write the interface before work begins |
| src/frontend | Frontend | Consume the agreed interface |
| test | Test engineer | Exercise observable acceptance criteria |

Keep shared contract files under a single task owner. Start dependent workers after
their prerequisite branch is integrated or provide a stable stub in the base commit.
