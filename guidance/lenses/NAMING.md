---
name: NAMING
applies: Naming or renaming classes, methods, routes, tables, or domain terms, or auditing terminology.
pairsWith: [AUDIT, SPEC_WRITING, FEATURE_IMPLEMENTATION]
---

# Naming

Choose the name that is most honest about responsibility and boundary. Weigh, in order: semantic accuracy, boundary clarity, consistency with the repository's terms, durability, and brevity.

- Name by responsibility, not mechanism. Use domain language for domain concepts, and take frozen terms from the spec, `LARAVEL_DDD_ARCHITECTURE.md` (bundled at [`../LARAVEL_DDD_ARCHITECTURE.md`](../LARAVEL_DDD_ARCHITECTURE.md)), and `CONTEXT_MAP.md`.
- Let the name show the layer:
  - use cases are verb phrases for one intentional action;
  - entities and aggregates are nouns with identity;
  - value objects are singular concepts;
  - DTOs name their payload's role;
  - repository ports name their aggregate;
  - adapters keep the role's name and add the mechanism only when it matters;
  - listeners name the reaction;
  - enums name one business dimension.
- Commands sound active and queries sound read-only. Don't hide side effects.
- Avoid vague containers such as `Helper`, `Manager`, `Processor`, `Data`, `Info`, and `Util`, unless the repository already uses the term precisely.
- Check siblings and callers before proposing a name. "Keep the current name" is a valid answer, so don't pad it with weaker alternatives.
- If no name fits, the responsibility is unclear or the code is in the wrong layer. Say so rather than naming it into hiding.

For a terminology audit, report collisions, synonyms, overloaded terms, and boundary leaks, each with evidence, the recommended canonical term, and the cost of migrating to it.
