# TypeScript / JavaScript 学习与源码笔记

> 本文整理了阅读与编写 BugRCA 源码过程中沉淀的 TS / JS 核心概念、常见陷阱、类型体操与异步并发模式。仓库级编码规范请配合阅读 [TypeScript-conventions.md](./TypeScript-conventions.md)。

## 目录

- [1. 核心心智模型](#1-核心心智模型)
  - 1.1 类型世界和值世界
  - 1.2 冒号 `:` 的解构陷阱与三副面孔
  - 1.3 `=>` 在值世界和类型世界的区别
  - 1.4 运算符重载般的视觉错觉（`|`、`&`、`in`）
  - 1.5 `typeof` 可获取的 8 个固定类型值
  - 1.6 为什么 TS / JS 可以直接遍历并打印键名？
  - 1.7 原型链和原型对象
- [2. 运行时语法与常见陷阱](#2-运行时语法与常见陷阱)
  - 2.1 空值语义（`undefined` vs `null`）与 `??`
  - 2.2 `...` 的两面性：展开（Spread）与剩余（Rest）
  - 2.3 条件展开 `...(cond ? { key } : {})` 与可选属性陷阱
  - 2.4 遍历对象与数组：`for...of`、`for...in` 与 `Object.entries()`
  - 2.5 `Number.isFinite` 与全局 `isFinite`
- [3. TypeScript 类型系统基础](#3-typescript-类型系统基础)
  - 3.1 字面量类型、`as const` 与 `T[number]`
  - 3.2 `(string & {})`：保留字面量自动补全的黑魔法
  - 3.3 索引签名
  - 3.4 联合类型、可辨识联合类型与类型谓词
  - 3.5 结构化类型的注意点
  - 3.6 “泛型函数”和“泛型类型里的函数”
  - 3.7 函数重载（编译期多签名 vs 运行时单实现）
- [4. 类型推导与类型体操](#4-类型推导与类型体操)
  - 4.1 总览：从一个类型推导出另一个类型
  - 4.2 `extends`（约束与判断）与 `keyof`
  - 4.3 映射类型与 `-?`
  - 4.4 常用内置工具类型（`Partial` / `Pick` / `Exclude` / `Record<never, never>` 与 `never`）
  - 4.5 类型查表 `T[K]` 与 `ConstructorParameters` / `ReturnType`
  - 4.6 `infer`：条件类型里的“捕获”
  - 4.7 模板字面量类型
  - 4.8 递归条件类型
  - 4.9 自引用泛型约束 `T extends Valid<T>` 与 `string extends K`
  - 4.10 练习：从 parser 推回数据类型
- [5. 异步并发与项目实战模式](#5-异步并发与项目实战模式)
  - 5.1 `setTimeout` 与 `AbortSignal.any`
  - 5.2 Promise 链式互斥锁与确定赋值断言 `!:`
  - 5.3 异步协作三件套：`pendingRpcs` 配对表、`async function*` 流拼接、`void` 后台调用

---

## 1. 核心心智模型

### 1.1 类型世界和值世界

在 TypeScript 中，**类型世界（Type World）**和**值世界（Value World）**是两个不同的概念。类型世界是指编译时的类型系统，它用于检查代码的类型安全性；而值世界是指运行时的实际值和对象。

阅读任何一行代码时，先看它是在冒号后面（类型世界），还是在等号后面 / 函数体里（值世界）。

### 1.2 冒号 `:` 的解构陷阱与三副面孔

```ts
// 看着像给参数 a 标了 number 类型，实际它完全活在 JS 值世界！
// 它的意思是：把入参对象的 a 属性解构出来，重命名成一个叫 number 的局部变量
function bad({ a: number }) {}

// 正确写法：先写完值世界的解构，再在外面用冒号切进类型世界
function good({ a }: { a: number }) {}
```

在函数参数列表里，花括号 `{}` 里面永远是 JS 的地盘（只能写默认值 `=` 或重命名 `:`），整个 `{}` 结束之后的冒号 `:` 才是 TS 类型的入口。

跟 `...`（展开 vs 剩余）一样，花括号 `{ key: x }` 也要先分清**类型世界还是值世界**，再分清**给出数据还是接收数据**：

| 写法示例 | 所在世界 / 位置 | 本质 | 含义与数据流向 |
| :--- | :--- | :--- | :--- |
| `function fn(): { siteBaseUrl: URL }` | 类型世界（函数签名、变量声明、`interface`） | TS 类型标注 | `URL` 是**类型**，约束对象必须有 `siteBaseUrl` 属性 |
| `return { normalized, siteBaseUrl: parsed }` | 值世界 · 给出端（`=` 右边、`return` 后面） | 构造新对象 | **从右往左装**：把已有变量 `parsed` 的值，放进新对象的 `siteBaseUrl` 属性 |
| `const { siteBaseUrl: parsed } = obj` | 值世界 · 接收端（`=` 左边、函数形参） | 解构重命名 | **从左往右拆**：取出 `obj.siteBaseUrl`，存进新建的局部变量 `parsed` |

一句记忆：在 `return { ... }` 或 `const obj = { ... }` 里创建对象时，里面永远是 JS 值世界（只能写 `属性名: 值`）；如果把变量本身直接改名成 `siteBaseUrl`，就可以和 `normalized` 一样简写成 `return { normalized, siteBaseUrl }`。

### 1.3 `=>` 在值世界和类型世界的区别

1. **值世界：箭头函数（Lambda 函数）**
   - **表达式体（无 `{}`）**：`() => timeoutController.abort()` 自带隐式 `return`，执行 `abort()` 并返回它的返回值（`undefined`）；**注意带括号 `()` 才会调用，不带括号只是返回方法本身**。
   - **代码块体（有 `{}`）**：`(): void => { clearTimeout(timer); }` 不自动 `return`，只执行语句，适合返回 `void` 的纯副作用操作。
   - 传给 `setTimeout(() => timeoutController.abort(), ms)` 时不能省略外层箭头函数：加括号直接传会立刻执行，不加括号直接传 `timeoutController.abort` 会丢失 `this` 指向。

2. **类型世界：函数类型签名**
   ```ts
   private readonly getToken: (() => string | undefined) | undefined;
   ```
   - 冒号 `:` 右边全是 TS 类型：`() => string | undefined` 表示“无参且返回 `string | undefined` 的函数类型”；
   - 外层括号 `(...) | undefined` 表示 `getToken` 这个字段**本身**也可能是 `undefined`（如果不加外层括号，会变成“一定是函数，返回值多了一个 `| undefined`”）；
   - 所以使用时要用可选链调用：`this.getToken?.()`。

### 1.4 运算符重载般的视觉错觉（`|`、`&`、`in`）

`|` 和 `&` 在值世界是位运算，在类型世界是集合的并集与交集；`in` 在值世界是检查对象运行时有没有某个属性，在类型世界（`[K in keyof T]`）则是遍历键名集合的循环语法。

### 1.5 `typeof` 可获取的 8 个固定类型值

运行时 `typeof` 运算符固定只会返回以下 8 个字符串值之一：

`bigint`、`boolean`、`number`、`string`、`symbol`、`undefined`、`object`、`function`

### 1.6 为什么 TS / JS 可以直接遍历并打印键名？

虽然 TypeScript 也有类似 C++ 的静态类型检查（`interface` / `type` 编译后也会消失），但它的底层运行时（JavaScript 引擎）里，每一个对象在内存中都是一个动态的哈希表（字典）。

这意味着不管你在 TS 里有没有写类型定义，在代码真正运行的时候，对象的属性名（Key）作为实实在在的字符串，和值（Value）一起保存在内存里。

所以 JavaScript 原生就自带完整的运行时自省 / 反射能力：

- `Object.keys(user)`：直接拿到所有键名的字符串数组 `['name', 'age']`。
- `Object.values(user)`：直接拿到所有值的数组 `['Alice', 25]`。
- `Object.entries(user)`：直接拿到键值对数组 `[['name', 'Alice'], ['age', 25]]`。
- `console.log(user)`：甚至连遍历都不用写，直接扔进 `console.log`，引擎就能把整个对象的键和值原原本本打印出来。

### 1.7 原型链和原型对象

对象有隐式原型和显式原型两种：显式原型是函数的 `prototype` 属性，隐式原型是对象的 `[[Prototype]]` 内部槽位（在 JS 里可以通过 `__proto__` 或 `Object.getPrototypeOf()` 访问）。

原型链其实就是对象通过 `[[Prototype]]` 链接起来的一条链路，JS 引擎在访问对象属性时，会沿着这条链路向上查找，直到找到属性或到达原型链顶端（`null`）。

访问路径是先从隐式原型找到构造函数的显式原型，再从显式原型找到它的隐式原型，依次类推。函数本身也是一个对象，所以这样就串起来了。

---

## 2. 运行时语法与常见陷阱

### 2.1 空值语义（`undefined` vs `null`）与 `??`

#### 空值

在 JavaScript / TypeScript 里：

1. 属性没有传（对象里不存在这个 key）时，读取 `config.timeout` 的运行时结果永远是 `undefined`。
   例如：`new HttpClient({ baseUrl: 'https://example.com' })` 中，`'timeout' in config` 为 `false`，而 `config.timeout` 的值是 `undefined`。
2. `null` 永远不会自动产生，只有调用方或外部数据（如 JSON）显式写了 `null`（例如 `{ timeout: null }`）时，它才会是 `null`。

#### `??`（空值合并运算符）

`??` 是 JavaScript 和 TypeScript 中的空值合并运算符（Nullish Coalescing Operator）。它用于在左侧的表达式为 `null` 或 `undefined` 时，返回右侧的默认值；否则返回左侧的值。

### 2.2 `...` 的两面性：展开（Spread）与剩余（Rest）

在 TypeScript（以及现代 JavaScript ES6+）中，`...` 三个点有两种完全相反的作用，具体取决于它出现的位置：**展开运算符（Spread Operator）** 或 **剩余参数 / 元素（Rest Parameter / Rest Element）**。

一句话区分“展开（Spread）”和“剩余（Rest）”——都用 `...`，看它站在“给出数据”还是“接收数据”的一侧：

- **展开（Spread）**：把一个已有对象 / 数组拆散放进去（通常在等号右边、对象 / 数组字面量、函数调用实参里）：
  ```ts
  const copy = { ...config, timeout: 5000 }; // 展开对象
  const list = [...arr, 4];                  // 展开数组
  fn(...args);                               // 展开函数实参
  ```
- **剩余（Rest）**：把没匹配完的散落项打包收起来（通常在等号左边解构、或函数形参里）：
  ```ts
  const { domain, ...rest } = config; // 剩余属性：rest 是去掉 domain 后剩下的对象
  function fn(first, ...others) {}    // 剩余参数：others 是第 2 个起的所有参数组成的数组
  ```

### 2.3 条件展开 `...(cond ? { key } : {})` 与可选属性陷阱

当 `tsconfig.json` 开启 `exactOptionalPropertyTypes: true` 时，对于可选属性（如 `RequestInit` 的 `body?: BodyInit | null`），**“不传这个 key”** 和 **“传了 key 但值为 `undefined`”** 是两回事：后者会触发 TS 报错。

由于 JS 的对象字面量 `{ ... }` 内部不能直接写 `if`，可以用三目运算符配合对象展开 `...` 实现“条件属性”：

```ts
// ✅ 条件成立时展开 { body }（加入 1 个 key）；不成立时展开 {}（加入 0 个 key）
const response = await fetch(url, {
    method,
    headers,
    ...(body !== undefined && body !== null ? { body } : {}),
});
```

- 必须套 `{ body }` 和 `{}`：因为对象字面量里的 `...` 后面只能跟对象；如果直接写 `...body` 会把字符串按字符索引拆开。
- 如果觉得一行三目太绕，完全等价的直白写法是先建对象再 `if` 赋值：
  ```ts
  const init: RequestInit = { method, headers };
  if (body !== undefined && body !== null) {
      init.body = body;
  }
  ```

### 2.4 遍历对象与数组：`for...of`、`for...in` 与 `Object.entries()`

#### `for...of` 和 `for...in` 的区别

- `for...of`（取“值”）：用来遍历数组，直接拿到里面的每一个元素值（配合 `Object.entries()` 就能同时拿到对象的键和值，是目前最推荐的写法）。
- `for...in`（取“键”）：用来遍历对象，但每次只能拿到属性名（key），还需要自己写 `shape[key]` 去取值，而且容易把原型链上的多余属性也遍历出来，所以现代代码里通常更推荐用 `for (const [key, value] of Object.entries(obj))` 替代它。

#### `Object.entries()`

`Object.entries()` 是 JavaScript 的内置方法，英文 entries 的意思是“条目 / 记录”。

- **作用**：把一个对象（Object）的每一对 `key: value`，拆成 `[key, value]` 这样的小数组，最后打包成一个二维数组返回。
- **为什么要用它？**：因为普通对象（`{ ... }`）不能直接用 `for...of` 循环遍历，必须先用 `Object.entries()` 把它转成数组才行。

### 2.5 `Number.isFinite` 与全局 `isFinite`

在校验超时时间等数字参数时，只写 `timeoutMs <= 0` 拦不住 `NaN` 和 `Infinity`（`NaN <= 0` 和 `Infinity <= 0` 结果都是 `false`，传进 `setTimeout` 会变成 `0ms` / `1ms` 立即触发）。

- `Number.isFinite(x)`：**不做隐式类型转换**，只有实实在在的有限数字返回 `true`，遇到 `NaN`、`Infinity`、`-Infinity` 或非数字（如 `'123'`）一律返回 `false`。
- 全局 `isFinite('123')`：会先把字符串转成数字再判断并返回 `true`，不如 `Number.isFinite` 严格安全。

---

## 3. TypeScript 类型系统基础

### 3.1 字面量类型、`as const` 与 `T[number]`

#### 字面量类型

字面量类型（Literal Type）是 TypeScript 中的一种特殊类型，它表示一个具体的值，而不是一类值。字面量类型可以是字符串字面量、数字字面量或布尔字面量。字面量类型也是一个类型，只是这个类型有且只有一个值就是它本身（该字面量对应的运行时值）。

#### `number` 与 `T[number]`

在类型世界里，`number` 是所有数字的全集，而 `1`、`2`、`3` 等是它的子集。所以在类型世界里，我们可以使用 `T[number]` 来获取数组（或元组）`T` 中所有元素的联合类型。

#### `as const`

1. **普通数组 `string[]`（长度不固定、元素可修改）**
   在没有 `as const` 时，TS 认为这个数组随时可能执行 `.push('new')` 或 `A[0] = 'other'`。既然长度和内容都不确定，TS 只能退而求其次，用最宽泛的 `string[]` 来表示“里面装了一堆数量不定的字符串”。
2. **只读元组 `readonly ['active', 'resolved', 'closed']`（长度固定、内容锁死）**
   加上 `as const` 后，你向编译器立下了军令状：“这个数组永远只有这 3 个元素，顺序不能变，每个位置的值也不能改，也不能新增或删除。”
   既然长度固定为 3，且每个位置的值都死死固定了，TS 就不再需要用宽泛的 `string[]` 去兜底，而是直接把每个坑位精确标记出来，变成了元组（Tuple）类型。

```ts
const BUG_STATUS = ['active', 'resolved', 'closed'] as const;
// TS 推断出 BUG_STATUS 的类型是 readonly ['active', 'resolved', 'closed']
// 也就是一个只读元组，长度固定为 3，每个位置的值都被锁死了。
type BugStatus = (typeof BUG_STATUS)[number];
// 这里的 (typeof BUG_STATUS)[number] 是一个索引访问类型，
// 它表示“从 BUG_STATUS 这个元组里取出任意一个位置的值”，
// 也就是 'active' | 'resolved' | 'closed' 这个联合类型。

const A = ['active', 'resolved', 'closed'];
// typeof A 推出的是：string[]
```

### 3.2 `(string & {})`：保留字面量自动补全的黑魔法

`(string & {})` 是 TypeScript 社区里非常著名的一个**类型黑魔法（Type Trick）**，它的唯一目的是：在保留“任意字符串都合法”的同时，让 IDE（如 VS Code）依然能弹出前面那几个字面量（`'p2p'`、`'group'`）的代码自动补全提示！

1. **如果不写 `(string & {})`，直接写 `'p2p' | 'group' | string` 会怎样？**
   在 TypeScript 的类型集合运算中，`string` 是所有字符串的全集，而 `'p2p'` 和 `'group'` 只是它的两个子集。当你写 `'p2p' | 'group' | string` 时，TS 编译器在内部优化类型时，会直接触发**类型吸收（Type Absorption）**：
   ```ts
   type ChatType = 'p2p' | 'group' | string;
   // 编译器化简后的实际类型：string （'p2p' 和 'group' 被完全吞掉了！）
   ```
   结果就是：虽然代码编译都能通过，但你在写 `chatType: "` 时，IDE 不会给你任何关于 `'p2p'` 或 `'group'` 的智能提示，因为编译器认为它就是一个普通的 `string`。

2. **加上 `(string & {})` 后发生了什么？**
   这利用了 TypeScript 编译器的两个微妙机制：
   - `{}` 的含义：在 TS 类型系统中，`{}` 并不代表“空对象”，而是代表“除了 `null` 和 `undefined` 之外的所有非空值”。
   - `string & {}` 的效果：从数学集合上看，所有字符串本来就不是 `null` 或 `undefined`，所以 `string` 和 `{}` 取交集，在类型约束上完全等价于 `string`（任意字符串都能传进去，不会报错）。
   - 骗过编译器化简：因为 `string & {}` 披了一层交叉类型的“外衣”，TS 编译器在计算联合类型时不会立即把它和前面的 `'p2p' | 'group'` 合并吸收！

最终在 IDE 里的体验就变成了：
- **有智能提示**：打字时，IDE 的自动补全列表里会清晰地弹出 `'p2p'` 和 `'group'` 供你选择。
- **高度可扩展**：如果你业务里遇到飞书 / 钉钉新增的 `'topic_group'` 或自定义类型，直接传 `'custom_type'` 过去，TypeScript 也不会报错。

### 3.3 索引签名

`{ [s: string]: unknown }` 是 TypeScript 的索引签名（Index Signature）写法，里面的 `s` 只是个随便起的占位名，用来提示“这里放的是字符串键”（写成 `[key: string]: unknown` 或 `[k: string]: unknown` 完全等价）。

```ts
export interface CardElement {
    tag: string;
    [key: string]: unknown; // 这里的 [key: string] 和标准库里的 [s: string] 是同一个语法
}
// 它的意思是：“这个对象上，任意 string 类型的属性名，对应的值的类型都是 unknown。”
```

### 3.4 联合类型、可辨识联合类型与类型谓词

#### 联合类型和可辨识联合类型

联合类型真正强大的地方之一，是可以把多个不同结构的对象类型拼在一起，通过一个共同的字面量字段（比如 `type` 或 `kind`）来区分：

```ts
type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function handleResult(res: ParseResult<number>) {
  if (res.ok) {
    // TS 自动知道这里是 { ok: true; value: number }，可以直接访问 res.value
    console.log(res.value + 1);
  } else {
    // TS 自动知道这里是 { ok: false; error: string }，可以直接访问 res.error
    console.error(res.error);
  }
}
```

- 可辨识联合的核心是“共同的字面量字段 + 联合”；`switch` 里用 `never` 兜底只是用法之一，作用是在新增联合类型成员时让编译器报错提醒。

#### 类型谓词

类型谓词是 TypeScript 中的一种特殊类型，它用于在运行时检查一个值是否属于某个特定的类型。类型谓词通常用于自定义类型保护函数，以便在代码中进行更精确的类型推断，语法形式为 `value is xxx`。

### 3.5 结构化类型的注意点

在 `parseShape<T>(shape)` 中怎么体现？

`ShapeOf<T>` 算出目标结构：拿 `T` 的所有键（`keyof T`），用 `-?` 把所有可选属性变成必填键，并把属性值映射成对应的 `Parser` 或 `OptionalParser`。可以把它看作一个“新对象类型”，规定了 `shape` 必须长什么样。

- **少写属性一定报错**：因为目标结构里每个键都是必填的，传进去的对象少任何一个键，结构都不完整，TS 直接报错。
- **多写属性的区别**：
  1. **直接传对象字面量**：会触发 TS 的“多余属性检查”，多写键会报错。
  2. **先存变量再传参**：纯结构化类型检查下，只要包含目标结构要求的键且类型正确，多出来的属性通常不会报错。

```ts
interface User {
    id: number;
    age?: number;
}

parseShape<User>({
    id: parseNumber,
    age: optional(parseNumber),
    extra: parseString, // 直接传对象字面量时，TS 的“多余属性检查”会直接报错
});

const shape = {
    id: parseNumber,
    age: optional(parseNumber),
    extra: parseString, // 先存变量再传参时，多出来的属性通常不会报错
};
parseShape<User>(shape);
```

### 3.6 “泛型函数”和“泛型类型里的函数”

1. **`<T>` 绑定在类型上，而不是函数参数列表上**

   对比一下这两种完全不同的写法：

   ```ts
   // 写法 A：你的代码（<T> 在类型名字 Parser 后面，不在圆括号前面）
   type Parser<T> = (value: unknown, path: string) => T;

   // 写法 B：泛型函数（<T> 紧贴在圆括号前面）
   type GenericFn = <T>(value: unknown, path: string) => T;
   ```

   在你的代码里使用的是写法 A：
   - `<T>` 只是用来规定返回值的类型，它甚至没出现在参数 `(value: unknown, path: string)` 里。
   - 当有人写下 `parseString` 时，`T` 就已经被锁定为 `string` 了，这个函数实际上已经变成了：`(value: unknown, path: string) => string`（它本身就是一个普通的两参数函数，根本不接收 `<T>`）。

2. **在 `parseShape` 里为什么变成了 `unknown`？**

   再看 `parseShape` 内部这几行：

   ```ts
   for (const [key, spec] of Object.entries(shape) as Array<
       [string, Parser<unknown> | OptionalParser<unknown>]
   >) {
       if (isOptionalParser(spec)) {
           // 经过 isOptionalParser 判断后，TS 知道 spec 的类型是 OptionalParser<unknown>
           // 所以 spec.parse 的类型就是 Parser<unknown>
           // 展开就是：(value: unknown, path: string) => unknown
           result[key] = spec.parse(rawField, fieldPath);
       }
   }
   ```

   这里发生了两件事：
   - **类型被统一擦除为 `unknown`**：在 `for` 循环里，对象有十几个字段（有的返回 `number`，有的返回 `string`，有的返回 `boolean`），为了能在同一个循环里统一处理，作者用 `as Array<[string, Parser<unknown> | OptionalParser<unknown>]>` 把所有字段的 `<T>` 统一视作 `<unknown>`。
   - **直接传两个普通参数即可**：既然 `spec.parse` 的类型已经是 `Parser<unknown>`（也就是 `(value: unknown, path: string) => unknown`），调用它时只需要按照它的签名传入 `rawField` 和 `fieldPath` 这两个值就行，返回值会作为 `unknown` 存进 `result[key]`（因为 `result` 的类型本来就是 `Record<string, unknown>`，正好严丝合缝）。

   一句话记忆：`<T>` 在定义规则（如 `Parser<string>`）时就已经消费掉了，真正运行调用 `spec.parse(rawField, fieldPath)` 时，它就是一个普通的 JavaScript 函数调用。

### 3.7 函数重载（编译期多签名 vs 运行时单实现）

和 C++ 不同（C++ 编译器会根据不同参数类型生成多个真实符号），JavaScript 运行时根本没有函数重载，同一个名字只能对应**一个**真实函数体。

所以在 TypeScript 里写重载分两段：
1. **重载签名（上面无 `{}` 的几行）**：只活在类型世界，给外部调用方看，用来精确规定“传哪种参数组合 -> 返回哪种具体类型”。
2. **实现签名（最后带 `{}` 的一行）**：真正干活的 JS 函数体，它的参数和返回值类型必须宽泛到能兼容上面所有重载签名（且外部调用方看不到这一行签名）。

```ts
// 1. 编译期重载契约（无函数体）
function openSession(id: number, opts?: { skipTerminal?: false }): Promise<ActiveResult>;
function openSession(id: number, opts: { skipTerminal?: boolean }): Promise<ActiveResult | SkippedResult>;

// 2. 运行时唯一实现体（带 {}，内部统一按最宽泛情况分支处理）
async function openSession(
    id: number,
    opts: { skipTerminal?: boolean } = {},
): Promise<ActiveResult | SkippedResult> {
    // ...
}
```

> 补充：函数重载对外可见的是多个声明，实现签名对外不可见；很多时候可用泛型 + 条件类型替代，不要滥用。

---

## 4. 类型推导与类型体操

### 4.1 总览：从一个类型推导出另一个类型

| 目标 | 工具 | 例子 |
| :--- | :--- | :--- |
| 改每个属性 | 映射类型 | `{ [K in keyof T]?: T[K] }` 就是 `Partial` |
| 筛选属性 | 映射 + `as` 重映射 | 去掉所有函数属性 |
| 按条件选类型 | 条件类型 | `T extends string ? A : B` |
| 取出内部类型 | `infer` | 取函数返回值、数组元素 |
| 改属性名 | 映射 + 模板字面量 | `` { [K in keyof T as `get${Capitalize<K & string>}`]: T[K] } `` |

`parse.ts` 里的 `ShapeOf<T>` 就是这一类：从数据类型 `T` 推出 parser 的形状。

### 4.2 `extends`（约束与判断）与 `keyof`

`extends` 关键字在 TypeScript 中有多种用途，主要用于类型约束和继承，可用于泛型约束、接口继承、类继承等场景。

在写 `class A extends B` 时，`extends` 确实是“继承 / 扩展”的意思。但在 TypeScript 类型系统中，`extends` 的核心含义是 **“约束（限制范围）”** 或 **“判断（是否兼容 / 属于）”**。

- `keyof T`：提取对象 `T` 的所有属性名，组成一个联合类型。
  比如 `interface User { id: number; name: string }`，那么 `keyof User` 就是 `'id' | 'name'`。
- `K extends keyof T`：意思是“类型参数 `K` 必须被限制在 `T` 的属性名范围内”（即 `K` 只能是 `'id'` 或 `'name'`，不能乱传一个 `'age'` 进来）。
- `A extends B ? X : Y`（条件类型）：这里的 `extends` 相当于 `if` 判断——“如果 `A` 能赋值给 `B`（`A` 符合 `B` 的要求），结果就是 `X`，否则是 `Y`”。
- **泛型约束**：`T extends U` 表示类型参数 `T` 必须是类型 `U` 的子类型或兼容类型。在使用时遇到字面量类型，可以使用 `const T extends U` 这种方式来限制类型参数的范围，比如传入一个 `string[]`，可以把这个数组的元素类型保留 / 限制为某个特定的字面量类型。

### 4.3 映射类型与 `-?`

在 TS 的映射类型（`[K in keyof T]`）中：

- `?`：给属性加上“可选”标记。
- `+?`：明确表示加上“可选”标记（和 `?` 效果一样）。
- `-?`：减掉（移除）“可选”标记，把可选属性强制变成必填属性！

对比看一眼就懂了：

```ts
interface User {
    id: number;
    age?: number; // 可选
}

// 1. 原样遍历（保留 ?）
type CopyUser = {
    [K in keyof User]: User[K];
};
// 结果：{ id: number; age?: number }

// 2. 加上 -?（剥夺所有属性的 ?）
type RequiredUser = {
    [K in keyof User]-?: User[K];
};
// 结果：{ id: number; age: number }  <-- 注意 age 的问号被减掉了，变成必填了！
```

### 4.4 常用内置工具类型（`Partial` / `Pick` / `Exclude` / `Record<never, never>` 与 `never`）

#### `Partial<T>`

`Partial<T>` 是 TypeScript 提供的一个内置泛型类型，它将类型 `T` 的所有属性变为可选的。也就是说，使用 `Partial<T>` 可以创建一个新的类型，该类型的所有属性都是可选的。

#### `Pick<T, K>`

`Pick<T, K>` 是 TypeScript 提供的一个内置泛型类型，英文直译是“挑选”，它用于从类型 `T` 中选择一组属性 `K`，并创建一个新的类型。`K` 必须是 `T` 的属性名的子集。

```ts
interface User {
    id: number;
    name: string;
    age?: number;
}

// 只挑出 'id' 属性
type OnlyId = Pick<User, 'id'>;
// 结果等价于：{ id: number }

// 只挑出 'age' 属性（注意：原本的问号 ? 也会一起被挑出来！）
type OnlyAge = Pick<User, 'age'>;
// 结果等价于：{ age?: number }
```

#### `Exclude<T, U>`

`Exclude` 也是 TS 内置的工具类型，英文直译是“排除 / 剔除”。

作用：从联合类型 `T` 中，把包含在 `U` 里的类型踢出去。

```ts
// 假设某个属性是可选的：nickname?: string
// 在 TS 眼里，可选属性的类型实际上是：string | undefined

type CleanType = Exclude<string | undefined, undefined>;
// 把 undefined 踢出去，结果就只剩下：string
```

在代码里，`Exclude<T[K], undefined>` 就是为了把可选属性自带的 `undefined` 剥离掉，只保留它真正的数据类型（比如把 `number | undefined` 还原成 `number`）。

#### `Record<never, never>` 和 `never` 是什么？

`never` 并不等价于 `null`，`null` 也不是空对象 `{}`。

- `null`：是一个真实存在的值，代表“空值”。
- `never`：代表“永远不存在的类型”（空集合）。如果一个变量是 `never` 类型，说明它不可能有任何值。
- `Record<K, V>`：TS 内置工具类型，意思是“构造一个属性名为 `K`、属性值为 `V` 的对象类型”。比如 `Record<string, number>` 就是 `{ [key: string]: number }`。
- `Record<never, never>`：构造一个“没有任何属性名（`never`）”的对象类型——说白了，它就是一个没有任何属性约束的空对象 `{}`。（注：之所以写 `Record<never, never>` 而不直接写 `{}`，是因为在团队代码规范 ESLint 中，直接写 `{}` 会触发警告，用 `Record<never, never>` 是一种绕过 ESLint 报错的写法。）

### 4.5 类型查表 `T[K]` 与 `ConstructorParameters` / `ReturnType`

1. **类型字典查表 `MapType[Key]`**（相当于 C++ 模板里的 `Traits<Method>::Params`）：
   把“方法名 -> 参数 / 返回值类型”定义成一张 `interface` 映射表，配合泛型约束 `M extends keyof RequestMap`，就能在调用 `request(method, params)` 时根据传入的字符串字面量自动锁死对应的参数和返回值类型：
   ```ts
   interface RpcParamsMap {
       login: { email: string; password: string };
       ping: { timestamp: number };
   }
   function send<M extends keyof RpcParamsMap>(method: M, params: RpcParamsMap[M]): void {}
   // send('login', { timestamp: 1 }) -> 直接编译报错！
   ```

2. **从现有函数或类上“反抠”类型**：
   - `ReturnType<typeof setTimeout>`：提取 `setTimeout` 返回值的类型（跨 Node / 浏览器环境写定时器句柄最稳妥）。
   - `ConstructorParameters<typeof SessionManager>[0]`：提取 `SessionManager` 构造函数参数元组的第 `0` 个参数类型（不用额外导出内部 Config 接口也能保持类型同步）。

### 4.6 `infer`：条件类型里的“捕获”

`infer` 只能出现在条件类型 `extends` 的右边，意思是：如果能匹配这个形状，就把这个位置的类型取出来并起个名字。可以看成**类型层面的模式匹配**（类似 C++ 模板偏特化）。

```ts
type MyReturnType<F> = F extends (...args: any[]) => infer R ? R : never;
type A = MyReturnType<() => Promise<string>>; // Promise<string>

// 配合递归：一直拆到不是 Promise 为止（就是 Awaited 的原理）
type MyAwaited<T> = T extends Promise<infer U> ? MyAwaited<U> : T;
type B = MyAwaited<Promise<Promise<number>>>; // number
```

### 4.7 模板字面量类型

和值世界的模板字符串 `` `${a}-${b}` `` 一样，只是作用在类型上。联合类型会自动做笛卡尔积；也可以配合 `infer` 拆字符串。

```ts
type Event = 'click' | 'hover';
type Handler = `on${Capitalize<Event>}`; // 'onClick' | 'onHover'

type Pos = `${'top' | 'left'}-${'x' | 'y'}`; // 'top-x' | 'top-y' | 'left-x' | 'left-y'

type Prefix<S> = S extends `${infer P}_${string}` ? P : never;
type C = Prefix<'user_id'>; // 'user'
```

### 4.8 递归条件类型

条件类型里引用自己，用来处理嵌套结构。匹配到就继续拆，匹配不到就返回（类比 C++ 的模板递归）。

```ts
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
```

### 4.9 自引用泛型约束 `T extends Valid<T>` 与 `string extends K`

在 `StorageClient` 的 `insert<T extends ValidSqlRecord<T>>(table: string, data: T)` 中出现了两个进阶技巧：

1. **为什么 `IsOptionalProperty` 要在前面多加一句 `string extends K ? false : ...`？**
   - 当传入普通接口 `{ id: number; note?: string }` 时，`K` 是具体字面量 `'id'` 或 `'note'`，`string` 全集不可能赋值给单个字面量（`string extends 'id'` 为 `false`），走后面的 `Record<never, never> extends Pick<T, K>` 正常识别可选键。
   - 但如果有人传入宽泛字典 `Record<string, unknown>`，此时 `K` 本身就是 `string`（`string extends string` 为 `true`）！由于 `{}` 可以赋值给 `Record<string, unknown>`，如果不提前拦截，后面的 `Pick` 判空会把宽泛索引签名误判成“可选属性”。

2. **自引用约束 `T extends ValidSqlRecord<T>`**（类似 C++ 的 CRTP 奇异递归模板模式）：
   拿调用方传入的对象 `T` 自身的键名集合（`keyof T`）映射出一张“每个属性都必须是合法 `SqlValue`”的对照表，再反过来约束 `T` 自己，从而在编译期精准揪出哪个字段塞了不支持存入 SQLite 的嵌套对象。

### 4.10 练习：从 parser 推回数据类型

`ShapeOf<T>` 是“数据类型 → parser”，反过来“parser → 数据类型”就是 zod 里 `z.infer<>` 的原理：

```ts
type UnwrapParser<P> = P extends Parser<infer T> ? T : never;
// 进阶：给一个 shape 对象，推出解析后的对象类型 ShapeResult<S>
```

---

## 5. 异步并发与项目实战模式

### 5.1 `setTimeout` 与 `AbortSignal.any`

1. **`setTimeout(fn, ms)` 的执行时机**：调用 `setTimeout` 本身是**同步**的（立刻登记闹钟并返回 `timer` ID，不会阻塞后续 `fetch`）；传入的回调 `fn` 是**异步**的（至少等待 `ms` 后在主线程空闲时执行；若中途调用 `clearTimeout(timer)` 则永远不会执行）。
2. **`AbortSignal.any([...])`**：用于把多个取消源合并成一个 `AbortSignal`（类似 `Promise.race` 的“逻辑或”合并）。例如同时需要“内部超时 `timeoutController.signal`”和“外部手动取消 `options.signal`”时，只要其中任意一个触发 `abort`，合成后的信号就会立即中断请求或流。

### 5.2 Promise 链式互斥锁与确定赋值断言 `!:`

1. **为什么单线程 JS 也需要互斥锁？**
   JS 主线程虽然同一时刻只跑一行同步代码，但一旦遇到 `await`（网络请求、磁盘 / Git 子进程），当前协程就会挂起让出主线程。如果两个请求同时处理同一个 `bugId`，就会在 `await` 空隙交叉重入导致状态错乱。
   JS 没有阻塞线程的 `std::mutex`，标准做法是用 `Map<string, Promise<void>>` 把同一个 key 的异步任务串成一条“排队等前一个人解锁”的 Promise 链：

   ```ts
   private readonly locks = new Map<string, Promise<void>>();

   private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
       const previous = this.locks.get(key) ?? Promise.resolve();
       let release!: () => void; // !: 确定赋值断言
       const current = new Promise<void>((resolve) => {
           release = resolve;    // new Promise 的回调是同步立刻执行的！
       });
       this.locks.set(key, current);

       await previous;           // 排队等待上一个持有者调 release()
       try {
           return await task();
       } finally {
           if (this.locks.get(key) === current) {
               this.locks.delete(key);
           }
           release();            // 放行队列里的下一个等待者
       }
   }
   ```

2. **`let release!: () => void` 里的 `!:` 是什么？**
   叫**确定赋值断言（Definite Assignment Assertion）**。TS 编译器的静态流分析看不出 `new Promise((resolve) => ...)` 传入的回调会在构造瞬间同步执行，不加 `!` 会报错“使用前可能未赋值”；加上 `!:` 就是由开发者向编译器担保它在使用前一定已经初始化。

### 5.3 异步协作三件套：`pendingRpcs` 配对表、`async function*` 流拼接、`void` 后台调用

1. **单向通道变 RPC（`pendingRpcs` 挂起表）**：
   WebSocket 原生只有单向 `send()`，没法直接 `await` 对端回包。通用模式是生成唯一 `requestId`，把 `new Promise` 掏出来的 `{ resolve, reject, timer }` 存进 `Map<requestId, Entry>`；等 `onmessage` 收到带相同 `requestId` 的响应帧时，从 `Map` 取出并调用 `resolve(payload)`（断线或超时则统一 `reject`）。

2. **异步生成器无缝拼流（`async function*`）**：
   网络流（Stream）只能单向消费一次、不能倒带。当需要先“偷读”前 64KB 字节（`prefix`）检查是不是报错 JSON / HTML、确认正常后再把完整文件流落盘时，可以用 `Readable.from((async function* () { yield prefix; while (...) yield chunk; })())` 把已读出的头部内存块和剩余未读流重新缝合成一条完整的 `Readable` 流。

3. **`void asyncFn()` 显式后台脱钩**：
   在表达式前加 `void` 会执行该表达式并强行把返回值丢弃为 `undefined`。对返回 `Promise` 的异步函数写 `void runPollCycle()`（配合内部自带 `try/catch`），专门用来向阅读者和 ESLint（`no-floating-promises`）表明：“这里是有意在后台触发异步任务，不是漏写了 `await`”。
