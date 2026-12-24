---
name: sharpen
description: Use when tightening fuzzy ticket wording, eliminating ambiguous adjectives, and surfacing missing edge cases before implementation.
---

# Sharpen

## Purpose
Replace vague phrases ("make it better", "fast", "clean up") with testable conditions, exact boundaries, and edge-case checks.

## When to Use
- When a ticket already exists but leaves room for guesswork.
- Right before passing work to the Builder or Reviewer agent.

## Instructions
1. Replace every vague adjective with a concrete metric, state, or behavior.
2. Specify explicit **Inputs & Error Modes** (empty input, invalid types, network failure, boundary values).
3. Name the exact **Files / Modules** or feature boundary involved when known.
4. Add a deterministic pass/fail check for each requirement.
