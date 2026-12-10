/** Type machinery of the catalog. The en-US tree is the source of truth; every other locale must match its shape. */

/** A catalog tree: nested objects whose leaves are message templates. */
export interface CatalogTree {
  readonly [key: string]: string | CatalogTree;
}

/** Same keys as `T`, every leaf a string: what a translation must provide. */
export type Shape<T> = { readonly [K in keyof T]: T[K] extends string ? string : Shape<T[K]> };

/** Dotted path of every leaf. */
export type FlatKey<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : FlatKey<T[K], `${P}${K}.`>;
}[keyof T & string];

/** The leaf at a dotted path. */
export type ValueAt<T, K extends string> = K extends `${infer Head}.${infer Rest}`
  ? Head extends keyof T
    ? ValueAt<T[Head], Rest>
    : never
  : K extends keyof T
    ? T[K]
    : never;

type NotAName = '"' | ":" | "," | " " | "\n" | "'" | "{" | "}" | "[" | "]" | "(" | ")";

/** Names of the `{placeholders}` of a literal template. */
export type PlaceholdersOf<S extends string> = S extends `${string}{${infer Name}}${infer Rest}`
  ? (Name extends `${string}${NotAName}${string}` ? never : Name) | PlaceholdersOf<Rest>
  : never;

export type Param = string | number;

/** Parameter object a template needs; `string` (non literal) templates accept any names. */
export type ParamsOf<S> = string extends S
  ? Record<string, Param>
  : S extends string
    ? [PlaceholdersOf<S>] extends [never]
      ? undefined
      : { [N in PlaceholdersOf<S>]: Param }
    : never;

/** Trailing argument list of `t(key, ...args)`: absent when the template has no placeholder. */
export type ArgsOf<S> = [ParamsOf<S>] extends [undefined] ? [] : [params: ParamsOf<S>];

/** Base of a plural group: a node holding `one` and `other` leaves. */
export type PluralBase<K extends string> = K extends `${infer Base}.other` ? Base : never;

/** Like `ArgsOf` but `count` is supplied by `tn` itself. */
export type PluralArgsOf<S> = S extends string
  ? string extends S
    ? [params?: Record<string, Param>]
    : [Exclude<PlaceholdersOf<S>, "count">] extends [never]
      ? []
      : [params: { [N in Exclude<PlaceholdersOf<S>, "count">]: Param }]
  : never;
