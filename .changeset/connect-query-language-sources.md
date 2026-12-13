---
"@weaveintel/connect": minor
---

connect/sources: zero-copy tables over a query language. `createQueryLanguageSource` implements schemaWeave's
`SourceConnectorPort` (describeSchema, capabilities, query, get; create and update refuse) on the generic operation
runner. A connector pack describes, as data, the list operation, the columns (where each value is found, its kind, the
remote filter name, an optional choice map), the primary key, the input the built filter goes in and a pushdown
dialect: per operator a template, the AND/OR joiners, group and negation templates, and a literal style per kind of
value from a closed list. `compileFilter` writes the pushable part of the condition tree (values as typed literals,
identifiers only the declared ones) and returns the rest as `residual`. Ships `JQL_DIALECT`, `SERVICENOW_DIALECT` and
`ODATA_DIALECT` as data; `checkDialect` checks a pack's own. A table that reads as the person runs only under the
person's own credential, opened per read by the host's reader. A read that needs more pages than the operation's cap
refuses (`TOO_MANY_ROWS`) instead of answering short.
