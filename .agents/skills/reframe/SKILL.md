---
name: reframe
description: Use when turning a messy or vague user request into a crisp, structured agent specification with goal, scope, constraints, and verification proof.
---

# Reframe

## Purpose
Translate informal human notes into a clear, unambiguous specification that coding agents can execute without guessing.

## When to Use
- Before starting a new ticket or feature whose description sounds broad or conversational.
- When multiple requirements are mixed together without clear acceptance criteria.

## Instructions
1. Extract the single **Goal** in one concrete sentence (observable user outcome).
2. List **In-Scope** changes and explicitly state **Out-of-Scope** items.
3. Capture **Constraints** (root-cause fixes only, boundary rules, type safety, no quick-fix timers).
4. Define **Verification Proof** (exact test commands, runtime checks, or screenshots that prove completion).
5. Flag whether **Human Review** is required before shipping.
