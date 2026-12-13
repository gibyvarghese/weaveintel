// SPDX-License-Identifier: MIT
/**
 * @weaveintel/connect/sources — source adapters on the generic operation runner (F-L2d). REST is the runner itself;
 * OData is a description turned into the runner's operation and mapping rows. A query-language source (JQL, ServiceNow
 * encoded query, OData `$filter`) compiles schemaWeave's condition tree with a pushdown dialect described as data.
 */
export { ODATA_COMPARISONS, ODATA_FILTER_INPUT, odataFilter, odataLiteral, odataOperation, type ODataComparison, type ODataField, type ODataFilter, type ODataLiteralType, type ODataOperation, type ODataSource } from './odata.js'
export { SourceReadError, createRunnerSource, odataSourceTable, type PushableFilter, type RunnerCondition, type RunnerOperation, type RunnerSourceCapabilities, type RunnerSourceContext, type RunnerSourceField, type RunnerSourcePort, type RunnerSourceQuery, type RunnerSourceQueryResult, type RunnerSourceSchema, type RunnerSourceTable, type SourceJson } from './virtual.js'
export { DIALECT_OPERATORS, IDENTIFIER_STYLES, JQL_DIALECT, LITERAL_MAX_LENGTH, LITERAL_STYLES, ODATA_DIALECT, SERVICENOW_DIALECT, SHIPPED_DIALECTS, SOURCE_FIELD_TYPES, checkDialect, compileFilter, isDialectIdentifier, operatorFitsType, pushableOperators, withScope, writeLiteral, type CompiledFilter, type DialectCondition, type DialectField, type DialectOperator, type IdentifierStyle, type LiteralStyle, type PushdownDialect, type SourceFieldType } from './dialect.js'
export { READS_AS, checkQueryLanguageTable, createQueryLanguageSource, queryLanguageFilter, queryLanguageOperation, type QueryLanguageField, type QueryLanguageList, type QueryLanguageReader, type QueryLanguageReading, type QueryLanguageTable, type ReadsAs } from './query-language.js'
