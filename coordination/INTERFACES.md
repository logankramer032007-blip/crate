# JavaScript contracts

Implemented in v2/audio/index.mjs and v2/catalog/index.mjs. Use ES modules and Node built-ins in tests. Browser code must remain browser compatible.

- summarizeSections([{start,end,vector,quality?}]) returns {vector,sections}. Seconds, finite nonzero vectors from one model, quality 0 to 1. Keep section offsets. Reject invalid or cancelled aggregate directions.
- createIndex([{id,model,vector}]).search({model,vector,k,exclude}) returns [{id,score}] in descending cosine order. Use canonical string IDs, versioned model and preprocessing keys, excluded ID arrays. Resolve identity before indexing. Scores are not probabilities.

Proposed boundaries for review

- Provider records carry {id,version,source,permissions:{play,analyze,store}}. Each capability requires affirmative evidence. Only authorized representations can enter storage.
- Graph neighbors(id,limit) returns [{id,strength,confidence,evidence}]. Use bounded 0 to 1 values and stable ordering.
- Taste adjustment(context,id) returns a finite signed number bounded to ±0.05 initially, zero for no evidence.
- rank({query,candidates,preferences}) returns [{id,score,evidence,sections}]. Missing evidence stays absent. Apply eligibility first. Expose evidence to UI without user history. No cross-model comparisons.
- Lead versions any incompatible change here before consumers adopt it.