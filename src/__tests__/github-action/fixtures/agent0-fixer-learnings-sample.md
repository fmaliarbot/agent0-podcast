# Agent0 Fixer Learnings
<!-- Auto-generated from approved PR review feedback. Last updated from PR #156 -->

- In Elixir pattern matches, always handle the {:error, _} case explicitly -- not just :ok (PR #142)
- Phoenix controller actions must return a conn -- don't forget to pipe through put_status (PR #156)
