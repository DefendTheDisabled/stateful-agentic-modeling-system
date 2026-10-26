/** Immutable AVL index. Path-copy updates bind old invocations without cloning an O(session) Map. */
export type Index<K, V> = Readonly<{ key: K; value: V; height: number; left?: Index<K, V>; right?: Index<K, V> }>;
const height = (node?: Index<unknown, unknown>) => node?.height ?? 0;
function node<K, V>(key: K, value: V, left?: Index<K, V>, right?: Index<K, V>): Index<K, V> {
  return { key, value, left, right, height: 1 + Math.max(height(left), height(right)) };
}
function left<K, V>(root: Index<K, V>): Index<K, V> {
  const next = root.right!;
  return node(next.key, next.value, node(root.key, root.value, root.left, next.left), next.right);
}
function right<K, V>(root: Index<K, V>): Index<K, V> {
  const next = root.left!;
  return node(next.key, next.value, next.left, node(root.key, root.value, next.right, root.right));
}
export function put<K extends string | number, V>(root: Index<K, V> | undefined, key: K, value: V): Index<K, V> {
  if (!root) return node(key, value);
  let next = key < root.key ? node(root.key, root.value, put(root.left, key, value), root.right)
    : key > root.key ? node(root.key, root.value, root.left, put(root.right, key, value))
      : node(key, value, root.left, root.right);
  const balance = height(next.left) - height(next.right);
  if (balance > 1) {
    if (height(next.left!.left) < height(next.left!.right)) next = node(next.key, next.value, left(next.left!), next.right);
    return right(next);
  }
  if (balance < -1) {
    if (height(next.right!.right) < height(next.right!.left)) next = node(next.key, next.value, next.left, right(next.right!));
    return left(next);
  }
  return next;
}
export function get<K extends string | number, V>(root: Index<K, V> | undefined, key: K): V | undefined {
  while (root) { if (key === root.key) return root.value; root = key < root.key ? root.left : root.right; }
}
/** Ordered range: lower bound inclusive, upper bound exclusive. */
export function* range<K extends string | number, V>(root?: Index<K, V>, lower?: K, upper?: K, reverse = false): Generator<V> {
  if (!root) return;
  const below = lower !== undefined && root.key < lower, above = upper !== undefined && root.key >= upper;
  if (!reverse && !below) yield* range(root.left, lower, upper, reverse);
  if (reverse && !above) yield* range(root.right, lower, upper, reverse);
  if (!below && !above) yield root.value;
  if (!reverse && !above) yield* range(root.right, lower, upper, reverse);
  if (reverse && !below) yield* range(root.left, lower, upper, reverse);
}
