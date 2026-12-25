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
  - 2.6 闭包（Closure）与 `this` 绑定规则
  - 2.7 `using` 与 `Symbol.dispose`：TS 版的 C++ RAII
- [3. TypeScript 类型系统基础](#3-typescript-类型系统基础)
  - 3.1 字面量类型、`as const` 与 `T[number]`
  - 3.2 `(string & {})`：保留字面量自动补全的黑魔法
  - 3.3 索引签名
  - 3.4 联合类型、可辨识联合类型与类型谓词
  - 3.5 结构化类型的注意点
  - 3.6 “泛型函数”和“泛型类型里的函数”
  - 3.7 函数重载（编译期多签名 vs 运行时单实现）
  - 3.8 `satisfies` 运算符：校验类型但不丢失精确推导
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
  - 4.11 分布式条件类型与 `[T] extends [U]`
  - 4.12 协变与逆变：为什么回调函数参数经常报错
- [5. 异步并发与项目实战模式](#5-异步并发与项目实战模式)
  - 5.1 `setTimeout` 与 `AbortSignal.any`
  - 5.2 Promise 链式互斥锁与确定赋值断言 `!:`
  - 5.3 异步协作三件套：`pendingRpcs` 配对表、`async function*` 流拼接、`void` 后台调用
  - 5.4 Event Loop：微任务、宏任务与主线程阻塞
  - 5.5 异步编排原语与异常安全（`Promise.all*`、`unhandledRejection`、`catch (err: unknown)`）
- [6. 模块系统与工程化](#6-模块系统与工程化)
  - 6.1 ESM 与 CommonJS 核心差异
  - 6.2 `tsconfig` 模块解析与 `verbatimModuleSyntax`
  - 6.3 `package.json` 的 `exports` 与 `.d.ts` 分发
- [7. 类型体操进阶](#7-类型体操进阶)
  - 7.1 `never` 与穷尽检查
  - 7.2 联合类型操作：`UnionToIntersection`、`LastOf` 与联合转元组
  - 7.3 变型标注 `in` / `out`
  - 7.4 `NoInfer<T>`：禁止某个位置参与推断
  - 7.5 模板字面量递归实战
  - 7.6 `const` 类型参数与推导式类型谓词
  - 7.7 `asserts` 断言函数
  - 7.8 类型编程的边界：什么时候该停手
- [8. 声明文件与工程化进阶](#8-声明文件与工程化进阶)
  - 8.1 `namespace`、声明合并与模块增强
  - 8.2 手写 `.d.ts`：ambient 声明、`declare global` 与 `typeof import`
  - 8.3 `tsc --build` 与 project references
  - 8.4 `isolatedDeclarations`、`erasableSyntaxOnly` 与 Node 原生类型擦除
  - 8.5 类型测试：`@ts-expect-error` 与 `expectTypeOf`
  - 8.6 typescript-eslint 类型感知规则
- [9. 运行时与元编程进阶](#9-运行时与元编程进阶)
  - 9.1 `Proxy` 与 `Reflect`
  - 9.2 `WeakMap` / `WeakSet`：弱引用关联数据
  - 9.3 同步 Generator 与 Iterator 协议
  - 9.4 `Error` 子类化与 `AggregateError`
  - 9.5 动态 `import()` 与按需加载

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

| 写法示例                                       | 所在世界 / 位置                                 | 本质        | 含义与数据流向                                                                      |
| :--------------------------------------------- | :---------------------------------------------- | :---------- | :---------------------------------------------------------------------------------- |
| `function fn(): { siteBaseUrl: URL }`        | 类型世界（函数签名、变量声明、`interface`）   | TS 类型标注 | `URL` 是**类型**，约束对象必须有 `siteBaseUrl` 属性                       |
| `return { normalized, siteBaseUrl: parsed }` | 值世界 · 给出端（`=` 右边、`return` 后面） | 构造新对象  | **从右往左装**：把已有变量 `parsed` 的值，放进新对象的 `siteBaseUrl` 属性 |
| `const { siteBaseUrl: parsed } = obj`        | 值世界 · 接收端（`=` 左边、函数形参）        | 解构重命名  | **从左往右拆**：取出 `obj.siteBaseUrl`，存进新建的局部变量 `parsed`       |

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
   - 之所以要这样写，是因为开启了 `strict`（含 `strictNullChecks`）：字段未初始化时类型不会自动带 `undefined`，必须显式声明 `| undefined`；如果关闭严格空值检查，就既不需要外层括号，也不需要多写一个 `| undefined`；
   - 所以在严格模式下使用时要用可选链调用：`this.getToken?.()`。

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

### 2.6 闭包（Closure）与 `this` 绑定规则

#### 闭包：按词法引用捕获，靠 GC 保活

在 JS 里，内部函数只要引用了外层函数的局部变量，就会把这些变量的引用打包带走，形成**闭包**。

- **类比 C++**：类似 lambda 的引用捕获 `[&]`，但因为 JS 有垃圾回收（GC），被闭包捕获的变量会自动提升到堆上存活，外层函数返回后也**不会悬空引用**。
- **反面陷阱（内存驻留）**：如果一个长期存活的监听器 / 定时器闭包无意中捕获了外层作用域里的大对象（如 50MB 的 `Buffer`），只要监听器不解绑，这个大对象就永远无法被 GC 回收。

#### `this` 的 4 条决定规则（与 C++ 最大差异之一）

C++ 成员函数里的 `this` 在编译期就绑定死了；JS 普通函数的 `this` 却是**在调用那一刻由“怎么调它”动态决定的**：

| 调用方式                     | 示例                                                                     | `this` 指向                                                |
| :--------------------------- | :----------------------------------------------------------------------- | :----------------------------------------------------------- |
| 1. 方法调用（隐式绑定）      | `client.send()`                                                        | 点号 `.` 前面的对象（`client`）                          |
| 2. 脱离对象裸调（最常见坑）  | `const fn = client.send; fn()`                                         | 严格模式下为 `undefined`（直接 `TypeError`）             |
| 3. 显式绑定                  | `fn.call(client, a)` / `fn.apply(client, [a])` / `fn.bind(client)` | 手动指定的第一个参数 `client`                              |
| 4. 箭头函数（词法 `this`） | `() => client.send()`                                                  | **没有自己的 `this`**，永远沿用定义时外层的 `this` |

```ts
class Timer {
    private count = 0;

    tick(): void {
        this.count += 1;
    }

    start(): void {
        // ❌ 直接传方法引用会丢失 this（调用时变成裸调，this === undefined）
        // setTimeout(this.tick, 100);

        // ✅ 用箭头函数包一层，或提前 bind
        setTimeout(() => this.tick(), 100);
    }
}
```

### 2.7 `using` 与 `Symbol.dispose`：TS 版的 C++ RAII

C++ 靠局部对象析构函数实现 RAII（出作用域自动解锁、关文件）；传统 JS 只能手写冗长的 `try { ... } finally { ... }`。

TypeScript 5.2+（对应 TC39 Explicit Resource Management 提案）引入了 `using` 和 `await using`：

- `using x = ...`：要求对象实现 `[Symbol.dispose](): void`，离开当前代码块（无论正常 `return` 还是抛异常）自动同步调用释放。
- `await using x = ...`：要求对象实现 `[Symbol.asyncDispose](): Promise<void>`，离开作用域时自动 `await` 异步释放（如关闭网络连接、刷盘）。
- 同一作用域声明多个 `using` 时，与 C++ 析构顺序一致，按**后进先出（LIFO）**依次清理。

```ts
function acquireFile(path: string): { path: string; [Symbol.dispose](): void } {
    console.log(`open ${path}`);
    return {
        path,
        [Symbol.dispose]() {
            console.log(`close ${path}`);
        },
    };
}

function work(): void {
    using file = acquireFile('/tmp/a.log');
    // 无论这里正常 return 还是 throw Error，退出 work() 前必然执行 close
    console.log(`use ${file.path}`);
}
```

> 运行时提示：Node 24+ 已原生支持 `Symbol.dispose`；如果在更旧的 Node 版本或需要降级编译的环境下使用，需在 `tsconfig.json` 的 `lib` 中包含 `esnext.disposable` 并确保目标运行环境具备 polyfill。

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

   **而写法 B（真正的泛型函数）则完全相反**：`<T>` 的决定权交给**每次调用方**，而不是定义函数类型时锁死：

   | 对比维度                    | 写法 A：`type Parser<T> = (...) => T`                    | 写法 B：`type GenericFn = <T>(...) => T`                                |
   | :-------------------------- | :--------------------------------------------------------- | :------------------------------------------------------------------------ |
   | `<T>` 确定时机            | 声明变量 / 标注类型时（如 `Parser<string>`）             | **每次调用函数时**（如 `fn<number>(...)` 或由实参推导）           |
   | 同一个函数能否换 `T` 调用 | 不能，已锁死                                               | **可以**，每次调用互不干扰                                          |
   | 类比 C++                    | `template<typename T> struct Fn { T operator()(...); };` | `struct Fn { template<typename T> T operator()(...); };`（泛型 lambda） |


   ```ts
   type Identity = <T>(x: T) => T;
   const id: Identity = (x) => x; // 声明时不写死 T
   const a = id<number>(123);     // 本次调用 T = number
   const b = id('hello');         // 本次调用 T 自动推导为 'hello'
   ```

   > 注意：写法 B 里如果像上面的 `GenericFn` 那样 `T` **只出现在返回值、不出现在任何参数里**，实战中属于反模式——函数仅凭 `unknown` 无法真正保证返回调用方任意指定的 `T`，内部只能靠不安全的 `as T` 强转；健康的写法 B 通常靠入参推导返回值（例如 5.2 的 `withLock: <T>(key: string, task: () => Promise<T>) => Promise<T>`）。
   >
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

### 3.8 `satisfies` 运算符：校验类型但不丢失精确推导

以前给配置对象做类型约束时，总有一个两难选择：

- **写类型标注 `: Type`**：能检查字段有没有写错，但会把值的类型**拓宽**成 `Type`，丢失具体字段名和具体字面量类型。
- **不写标注 / 写 `as const`**：保留了精确类型，但拼错字段名时编译器不会提前提醒。

TS 4.9 引入的 `satisfies` 完美兼顾两者——**“帮我校验它满足某个约束，但不要改变它原本推导出的精确类型”**，且纯编译期零运行时开销：

```ts
type RouteConfig = Record<string, string | { path: string; auth: boolean }>;

// 1. 类型标注：校验了结构，但 routes.home 退化成 string | { ... }，不能直接调 .toUpperCase()
const r1: RouteConfig = {
    home: '/',
    admin: { path: '/admin', auth: true },
};
// r1.home.toUpperCase(); // ❌ 报错：可能是对象

// 2. satisfies：既校验所有项都符合 RouteConfig，又保留精确推导！
const r2 = {
    home: '/',
    admin: { path: '/admin', auth: true },
} satisfies RouteConfig;

r2.home.toUpperCase(); // ✅ TS 明确知道 r2.home 是 string
r2.admin.auth;         // ✅ TS 明确知道 r2.admin 是 { path: string; auth: boolean }
// r2.unknownKey;      // ❌ 报错：不存在该属性（键名集合也没丢）
```

对比常见关键字的选择：

| 写法                         |          是否做编译期校验          |        是否保留精确类型        | 适用场景                                    |
| :--------------------------- | :--------------------------------: | :----------------------------: | :------------------------------------------ |
| `const x: T = val`         |                 是                 |       否（拓宽为 `T`）       | 需要刻意向上转型为抽象接口                  |
| `val as T`                 | **否**（强制断言，绕过检查） |      否（强行变成 `T`）      | 万不得已时手动兜底（尽量少用）              |
| `val satisfies T`          |                 是                 |          **是**          | 配置表、映射字典、既要防拼错又要精确推导    |
| `val as const satisfies T` |                 是                 | **是（锁定只读字面量）** | 常量枚举表 + 协议校验（如路由表、错误码表） |

---

## 4. 类型推导与类型体操

### 4.1 总览：从一个类型推导出另一个类型

| 目标         | 工具                 | 例子                                                           |
| :----------- | :------------------- | :------------------------------------------------------------- |
| 改每个属性   | 映射类型             | `{ [K in keyof T]?: T[K] }` 就是 `Partial`                 |
| 筛选属性     | 映射 + `as` 重映射 | 去掉所有函数属性                                               |
| 按条件选类型 | 条件类型             | `T extends string ? A : B`                                   |
| 取出内部类型 | `infer`            | 取函数返回值、数组元素                                         |
| 改属性名     | 映射 + 模板字面量    | ``{ [K in keyof T as `get${Capitalize<K & string>}`]: T[K] }`` |

`parse.ts` 里的 `ShapeOf<T>` 就是这一类：从数据类型 `T` 推出 parser 的形状。

### 4.2 `extends`（约束与判断）与 `keyof`

`extends` 关键字在 TypeScript 中有多种用途，主要用于类型约束和继承，可用于泛型约束、接口继承、类继承等场景。

在写 `class A extends B` 时，`extends` 确实是“继承 / 扩展”的意思。但在 TypeScript 类型系统中，`extends` 的核心含义是 **“约束（限制范围）”** 或 **“判断（是否兼容 / 属于）”**。

- `keyof T`：提取对象 `T` 的所有属性名，组成一个联合类型。
  比如 `interface User { id: number; name: string }`，那么 `keyof User` 就是 `'id' | 'name'`。
- `K extends keyof T`：意思是“类型参数 `K` 必须被限制在 `T` 的属性名范围内”（即 `K` 只能是 `'id'` 或 `'name'`，不能乱传一个 `'age'` 进来）。
- `A extends B ? X : Y`（条件类型）：这里的 `extends` 相当于 `if` 判断——“如果 `A` 能赋值给 `B`（`A` 符合 `B` 的要求），结果就是 `X`，否则是 `Y`”。
- **泛型约束**：`T extends U` 表示类型参数 `T` 必须是类型 `U` 的子类型或兼容类型。在使用时遇到字面量类型，可以使用 `<const T extends U>` 这种 `const` 类型参数写法（见 7.6）来保留字面量并限制类型参数的范围，比如传入一个 `readonly string[]` 时，可以把元素类型保留为具体的字面量元组。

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

### 4.11 分布式条件类型与 `[T] extends [U]`

写类型体操最容易踩的“隐形规则”之一：**分布式条件类型（Distributive Conditional Types）**。

当**同时满足**以下两个条件时：

1. 条件类型 `extends` 左边是一个**裸类型参数**（直接写 `T`，没有包在数组、元组或泛型里）；
2. 传入的 `T` 是一个**联合类型**（如 `string | number`）；

TypeScript 会自动把联合类型**拆成单个成员分别计算**，再把结果重新联合成一个新的联合类型：

```ts
type ToArray<T> = T extends unknown ? T[] : never;

// 因为 T 是裸类型参数，传入 string | number 会被拆开分发：
// ToArray<string> | ToArray<number>  ===>  string[] | number[]
type A = ToArray<string | number>; // string[] | number[]
```

内置工具类型 `Exclude<T, U>` 正是利用了这个机制：

```ts
type MyExclude<T, U> = T extends U ? never : T;
// MyExclude<'a' | 'b' | 'c', 'a'>
// 展开为：('a' extends 'a' ? never : 'a') | ('b' extends 'a' ? never : 'b') | ('c' extends 'a' ? never : 'c')
// 结果：never | 'b' | 'c' === 'b' | 'c'
```

#### 如何关闭分发？两边套 `[...]`

如果你希望把 `string | number` 当成一个整体判断，而不是拆开处理，只要把 `T` 包进单元素元组里（让它不再是“裸类型参数”）：

```ts
type ToArrayNonDist<T> = [T] extends [unknown] ? T[] : never;
type B = ToArrayNonDist<string | number>; // (string | number)[]
```

#### 经典坑：`never` 在分布式条件类型里会直接消失

在类型集合里，`never` 是**零个成员的空联合类型**。分发时遍历 0 次，整个条件类型连分支都不进，直接返回 `never`：

```ts
type IsNeverBad<T> = T extends never ? true : false;
type X = IsNeverBad<never>;  // ❌ 结果是 never，不是 true！

type IsNeverGood<T> = [T] extends [never] ? true : false;
type Y = IsNeverGood<never>; // ✅ 结果是 true
```

### 4.12 协变与逆变：为什么回调函数参数经常报错

在开启 `strict: true`（包含 `strictFunctionTypes: true`）后，写事件总线、回调注册表时经常遇到“明明子类型兼容，为什么赋值报错？”——核心原因在于**返回值协变、参数逆变**。

假设 `Dog` 是 `Animal` 的子类型（`Dog extends Animal`，即每条狗都是动物，且多一个 `bark()` 方法）：

1. **返回值 / 只读属性是协变（Covariant，方向相同）**：

   - `() => Dog` 可以赋值给 `() => Animal`。
   - 直觉：调用方期待拿到一只 `Animal`，你返回一只 `Dog`，完全安全。
2. **函数参数是逆变（Contravariant，方向相反）**：

   - `(a: Animal) => void` 可以赋值给 `(d: Dog) => void`（能处理任何动物的函数，自然能处理狗）。
   - **反过来不行**：`(d: Dog) => void` **不能**赋值给 `(a: Animal) => void`！
   - 直觉：如果注册表承诺传给回调一只 `Animal`，运行时真塞进一只 `Cat`，只懂处理 `Dog` 的回调一调 `d.bark()` 就会当场崩溃。

```ts
interface Animal { name: string }
interface Dog extends Animal { bark(): void }

type AnimalHandler = (a: Animal) => void;
type DogHandler = (d: Dog) => void;

const handleAnimal: AnimalHandler = (a) => console.log(a.name);
const handleDog: DogHandler = (d) => d.bark();

const h1: DogHandler = handleAnimal;    // ✅ 逆变安全：能处理所有 Animal，就能处理 Dog
// const h2: AnimalHandler = handleDog; // ❌ 报错：如果运行时传了 Cat，d.bark() 会炸
```

#### 工程里的两大高频撞墙现场

1. **统一回调容器**：
   想把 `(e: BugEvent) => void` 放进 `Map<string, (e: unknown) => void>` 会触发逆变报错（因为 `unknown` 是最宽的父类型，按逆变要求，放进去的回调必须能接受任意 `unknown`）。
   - **规范解法**：对外暴露泛型注册方法 `on<K extends keyof EventMap>(event: K, fn: (e: EventMap[K]) => void)` 保证调用方 100% 类型安全，只在容器内部做一次局部受控擦除，并在派发前按事件名收窄。
2. **联合函数调用参数坍缩为 `never`**：
   如果有两个函数组成的联合类型 `((x: string) => void) | ((x: number) => void)`，直接调用它时，TS 要求入参必须**同时满足**所有可能函数的参数类型——`string & number` 的交集直接坍缩为 `never`，导致传什么都报错。这也是写事件派发器时必须用泛型索引 `EventMap[K]`（见 4.5）而不是宽联合类型的根本原因。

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

### 5.4 Event Loop：微任务、宏任务与主线程阻塞

对有 C++ 多线程背景的开发者来说，Node.js 的并发模型可以类比为：**单线程 `Boost.Asio io_context` + 协作式协程（`async/await`）**。底层 I/O（网络、文件、定时器）由 libuv / OS 异步等待，但你的所有 JS/TS 业务代码都在**同一条主线程**上串行执行。

#### 一轮 Tick 的调度顺序

```text
  +--------------------+
  |  当前同步调用栈清空  |
  +---------+----------+
            |
            v
  +--------------------------------------------------+
  |  清空【全部】微任务队列 (Microtask Queue)          |
  |  - Promise.then / catch / finally                |
  |  - await 后面的续体代码                           |
  |  - queueMicrotask()                              |
  |  (注意：执行微任务期间新产生的微任务也会当场清完！)  |
  +---------+----------------------------------------+
            |
            v
  +--------------------------------------------------+
  |  取【一个】到期的宏任务 (Macrotask / I/O 阶段)     |
  |  - setTimeout / setInterval                      |
  |  - Socket / HTTP / 文件 I/O 回调                 |
  +---------+----------------------------------------+
            |
            +---------> 回到顶部，再次清空全部微任务
```

经典面试 / 排查验证题：

```ts
console.log('1: sync');
setTimeout(() => console.log('4: macrotask (timer)'), 0);
Promise.resolve().then(() => console.log('3: microtask (promise)'));
console.log('2: sync');
// 输出顺序永远是：1 -> 2 -> 3 -> 4
```

#### C++ 开发者最容易踩的两条并发铁律

1. **主线程没有时间片抢占，CPU 密集循环会冻结整个服务**：
   写一个耗时 2 秒的同步大循环、巨型正则回溯或大体积同步加密，期间所有 HTTP 请求、WebSocket 心跳、定时超时全部卡死。
   - 解决路径：轻量计算可分片 `await new Promise((r) => setImmediate(r))` 让出事件循环；真正的 CPU 密集型工作交给 `worker_threads`（Node 多线程）或下沉到 C++ 服务 / N-API 原生插件。
2. **微任务饥饿（Microtask Starvation）**：
   因为每轮必须把微任务队列**彻底清空**才去处理 I/O 和定时器，如果写出无限递归 `Promise.resolve().then(loop)`，事件循环就会永远卡在微任务阶段，连 `setTimeout` 和网络收包都进不来。

### 5.5 异步编排原语与异常安全（`Promise.all*`、`unhandledRejection`、`catch (err: unknown)`）

#### 1. 四大并发组合器对比

| API                          | 行为特点                                                                 | 典型适用场景                               |
| :--------------------------- | :----------------------------------------------------------------------- | :----------------------------------------- |
| `Promise.all(list)`        | 全部成功才返回结果数组；**任一失败立即 reject**（短路）            | 强依赖的并行查询（缺一个就无法继续）       |
| `Promise.allSettled(list)` | 永远等待全部结束，返回每项 `{ status: 'fulfilled' \| 'rejected', ... }` | 批量通知、多路清理、允许部分失败的聚合任务 |
| `Promise.race(list)`       | 谁最先落地（无论成功或失败）就取谁的结果                                 | 超时竞争、多源竞速                         |
| `Promise.any(list)`        | 谁最先**成功**就取谁；全部失败才抛 `AggregateError`              | 多备用节点容灾请求                         |

> 注意：`Promise.race` 或 `Promise.all` 提前返回后，**其他还在跑的异步任务并不会自动取消**！真正需要中断底层请求或子进程，必须配合 5.1 的 `AbortController` / `AbortSignal` 传递取消信号。

#### 2. `unhandledRejection`：没接住的异步异常会直接杀进程

在现代 Node.js（v15+ 默认行为）中，如果一个 Promise 变成 rejected 状态，但在当前事件循环结束前没有任何 `.catch()` 或 `try { await ... } catch` 接住它，Node 会触发 `unhandledRejection` 并**直接崩溃退出整个进程**。

这也是为什么：

- 像 5.3 里用 `void runPollCycle()` 脱离调用链后台运行时，函数内部**必须自带顶层 `try / catch`**；
- 不要先创建 Promise 晾在一边、隔了几个 `await` 之后再去 `await` 它（如果它提前 reject 了，在挂上 `await` 之前就会先触发 `unhandledRejection`）。

#### 3. `catch (err: unknown)` 与错误链 `cause`

JS 允许 `throw` 任何值（比如 `throw 'failed'` 或 `throw 404`，不一定是 `Error` 实例）。在 `strict` 模式下（`useUnknownInCatchVariables: true`），`catch (err)` 捕获到的默认类型是 `unknown` 而非 `any`：

```ts
try {
    await doSomething();
} catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // 推荐通过 ES2022 的 { cause: err } 保留底层原始堆栈，方便排查根因
    throw new Error(`执行失败: ${message}`, { cause: err });
}
```

---

## 6. 模块系统与工程化

写完单文件语法只是第一步，独立起一个 Node.js / TS 项目时，80% 的配置报错都来自“模块系统 + `tsconfig` + `package.json`”三者没对齐。

### 6.1 ESM 与 CommonJS 核心差异

JavaScript 历史上存在两套模块标准：

| 维度     | ESM（ECMAScript Modules，现代标准）                                                              | CommonJS（CJS，早期 Node 默认）                           |
| :------- | :----------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| 语法     | `import x from './a'` / `export const ...`                                                   | `const x = require('./a')` / `module.exports = ...`   |
| 加载时机 | **编译期静态解析**（支持 Tree-shaking、顶层 `await`）                                    | **运行时动态执行**（同步读取，可写在 `if` 里）    |
| 开启方式 | `package.json` 设置 `"type": "module"`，或文件用 `.mjs`                                    | 默认（无 `"type"`）或 `"type": "commonjs"` / `.cjs` |
| 路径变量 | 无 `__dirname`，用 `import.meta.dirname`（Node 20.11+）或 `fileURLToPath(import.meta.url)` | 原生提供 `__dirname`、`__filename`                    |

- **互操作规律**：ESM 可以直接 `import` CJS 模块；反过来，CJS 传统上只能用异步 `await import('esm-pkg')` 加载 ESM（Node 22+ 才逐步支持同步 `require()` 无顶层 `await` 的 ESM）。
- **新项目建议**：统一使用 ESM（就像本仓库 `package.json` 里的 `"type": "module"`）。

### 6.2 `tsconfig` 模块解析与 `verbatimModuleSyntax`

可以用 C++ 的构建概念来类比 TypeScript 产物：

- `.ts`：带类型的源码；
- `.js`：擦除类型后真正交给 Node / 浏览器运行的产物；
- `.d.ts`：**类型声明文件（等价于 C++ 的 `.h` 头文件）**，供下游 TS 项目做编译期类型检查和 IDE 补全，运行时完全不需要。

几个最容易踩坑的 `tsconfig.json` 核心开关：

1. **`moduleResolution`（编译器如何找模块）**：
   - `"bundler"`（本仓库使用）：面向现代打包器或直接执行器（`tsx`、esbuild、Vite），允许写 `import { foo } from './foo'`，不需要手写 `.js` 后缀。
   - `"nodenext"`：严格模拟 Node.js 原生 ESM 解析规则——即使源文件是 `foo.ts`，相对导入也**必须写成 `import { foo } from './foo.js'`**（因为 `tsc` 编译后不会帮你改写导入路径里的后缀）。
2. **`verbatimModuleSyntax: true`（本仓库已开启）**：
   - 强制规定：**只用于类型标注的符号，必须写成 `import type { User } from './types'`**（或行内 `import { type User, createUser }`）。
   - 原因：像 `tsx` / esbuild 这类单文件转译器不做跨文件类型分析，如果不显式标 `type`，它们分不清某个导入是“纯类型（应删除）”还是“带副作用的值（需保留）”，很容易在运行时引发循环依赖或模块找不到报错。
3. **`noEmit: true` vs 生成产物**：
   - 用 `tsx` / Vite 运行时，`tsc --noEmit` 只负责纯类型检查；如果发布给别的项目直接用 `node` 跑，则需要关闭 `noEmit` 并开启 `declaration: true` 同时输出 `.js` + `.d.ts`。

### 6.3 `package.json` 的 `exports` 与 `.d.ts` 分发

当你把一套 TS 代码封装成内部 SDK、公共工具包或 CLI 分发给其他项目时，现代标准是用 `package.json` 的 `exports` 字段精确声明对外边界（取代老旧的 `main` 字段）：

```json
{
  "name": "@myorg/rpc-sdk",
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    },
    "./protocol": {
      "types": "./dist/protocol.d.ts",
      "import": "./dist/protocol.js"
    }
  }
}
```

这样做有三个工程好处：

1. **封装内部实现**：未列入 `exports` 的 `./dist/internal/*` 文件外部无法直接 `import`，相当于 C++ 库只对外暴露公开头文件。
2. **类型与实现精确绑定**：`types` 条件必须放在最前面，确保 TS 编译器能为每个子路径准确匹配对应的 `.d.ts`。
3. **支持多入口与双模块格式**：必要时可以在同一条规则下同时提供 `"import"`（ESM）和 `"require"`（CJS）产物路径，让消费方无感接入。

---

## 7. 类型体操进阶

第 4 章掌握了类型体操的常用零件，这一章是把零件组合起来解决“真正难写”的类型题，同时讲清楚哪里该刹车。

### 7.1 `never` 与穷尽检查

`never` 是零成员的空联合类型，也是做**编译期穷尽检查（exhaustiveness check）**的关键。配合 `switch` 时，只要新增一个联合成员忘了处理，编译器就会当场报错：

```ts
type Shape =
    | { kind: 'circle'; radius: number }
    | { kind: 'square'; side: number };

// 这个函数本身永远不可能正常返回（入参为 never），只能 throw
function assertNever(value: never): never {
    throw new Error(`unexpected shape: ${JSON.stringify(value)}`);
}

function area(shape: Shape): number {
    switch (shape.kind) {
        case 'circle':
            return Math.PI * shape.radius ** 2;
        case 'square':
            return shape.side ** 2;
        default:
            // 一旦给 Shape 新增 'triangle'，shape 在 default 里不再是 never，
            // 这一行会立刻编译报错，强迫你补 case
            return assertNever(shape);
    }
}
```

- **为什么要 `assertNever` 而不是 `throw`**：`assertNever` 的参数是 `never`，编译器会检查“走到 default 时 `shape` 是否已经收窄为空集合”；函数返回类型是 `never`，也告诉调用方这里必然中断控制流。
- 一句话记忆：**`switch` 穷尽检查 = 可辨识联合 + `default: assertNever(x)`**，它把“漏写分支”从运行时 bug 提前成编译期错误。

### 7.2 联合类型操作：`UnionToIntersection`、`LastOf` 与联合转元组

这几个是类型体操里的“高等数学”：它们靠**逆变位 `infer`**（4.12 逆变 + 4.6 `infer` 的组合）实现联合与交叉之间的转换。

#### `UnionToIntersection`：联合转交叉

```ts
type UnionToIntersection<U> =
    (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void
        ? I
        : never;

type A = UnionToIntersection<{ a: 1 } | { b: 2 }>;
// 结果：{ a: 1 } & { b: 2 }
```

原理解释：

1. `U extends unknown ? (x: U) => void : never` 是分布式条件类型（4.11），把 `A | B` 拆成 `((x: A) => void) | ((x: B) => void)`；
2. 再用 `extends (x: infer I) => void` 去匹配这个“函数联合”。因为 `x` 处在**参数位置（逆变位）**，TS 必须找一个能同时满足两个函数签名的 `I`，于是自动推出 `A & B`；
3. 这就是“**联合从返回值位置进，交叉从参数位置出**”。

#### `LastOf`：取联合的最后一个成员

```ts
type LastOf<T> =
    UnionToIntersection<T extends unknown ? () => T : never> extends () => infer R
        ? R
        : never;

type Last = LastOf<'a' | 'b' | 'c'>; // 'c'
```

- 这里把联合成员放进**函数返回值位置**做成 `(() => A) | (() => B) | (() => C)`，先用 `UnionToIntersection` 变成重载函数交叉 `(() => A) & (() => B) & (() => C)`；
- 对重载函数做 `infer R` 时，TS 会取**最后一个重载签名**的返回值。
- 注意：这依赖编译器的重载推断顺序，联合成员的顺序本身不保证，只适合作为理解变型的练习，不要在业务里依赖具体顺序。

#### `UnionToTuple`：联合转元组

```ts
type UnionToTuple<T, Last = LastOf<T>> =
    [T] extends [never]
        ? []
        : [...UnionToTuple<Exclude<T, Last>>, Last];

type T = UnionToTuple<'a' | 'b' | 'c'>; // ['a', 'b', 'c']（顺序不保证）
```

- 每一步用 `LastOf` 揪出最后一个成员放到元组末尾，再用 `Exclude` 丢掉它，递归直到空联合 `never`；
- `[T] extends [never]` 的写法正是 4.11 里“关闭分布式 + 判断 never”的组合。

### 7.3 变型标注 `in` / `out`

TS 4.7 起可以在类型参数上显式标注变型（variance）：

```ts
// out：T 只出现在输出位置（返回值 / 只读属性）→ 协变
interface Producer<out T> {
    get(): T;
}

// in：T 只出现在输入位置（参数位置）→ 逆变
interface Consumer<in T> {
    accept(value: T): void;
}

// in out：T 同时出现在输入和输出位置 → 不变
interface Box<in out T> {
    get(): T;
    set(value: T): void;
}
```

- `out` 对应协变、`in` 对应逆变、`in out` 对应不变；写错位置（比如给 `Consumer` 标 `out`）编译器直接报错，相当于把 4.12 的规则固化到声明里。
- **编译器本来就会自动推断方差**，显式标注的收益有两个：一是大型类型库（如 React 类型、zustand）里能减少类型兼容性比较开销；二是文档化意图，防止后续改动悄悄破坏变型。
- 坑：接口里**方法简写**（`accept(value: T): void`）的参数即便在 `strictFunctionTypes` 下也是**双变**的（历史兼容），只有写成函数属性 `accept: (value: T) => void` 才走严格逆变。所以标了 `in`/`out` 时，编译器会更严格地按标注校验。

### 7.4 `NoInfer<T>`：禁止某个位置参与推断

TS 5.4 内置了 `NoInfer<T>`。它告诉编译器：**这个位置只用来看类型是否匹配，不要拿它来推断泛型参数**。

```ts
// 没有 NoInfer：'blue' 会把 C 拓宽成 'red' | 'yellow' | 'green' | 'blue'，导致拼错的颜色也能通过
declare function createStreetLight<C extends string>(
    colors: C[],
    defaultColor?: NoInfer<C>,
): void;

createStreetLight(['red', 'yellow', 'green'], 'red');  // ✅
createStreetLight(['red', 'yellow', 'green'], 'blue'); // ❌ 报错：'blue' 不在 colors 里
```

- **对比 C++**：类似“非推导上下文”（non-deduced context，比如 `typename identity<T>::type`），模板参数只从 `colors` 推，`defaultColor` 只做匹配校验。
- 常见场景：`defaultColor`、`initialValue` 这类“必须是指定集合之一”的默认值参数；也能用来给某个推断源降权。

### 7.5 模板字面量递归实战

4.7 讲了模板字面量基础，这里给三个真正会写到的递归案例：

#### 1) snake_case → camelCase

```ts
type CamelCase<S extends string> =
    S extends `${infer Head}_${infer Tail}`
        ? `${Head}${Capitalize<CamelCase<Tail>>}`
        : S;

type A = CamelCase<'user_name_id'>; // 'userNameId'
```

#### 2) 路由路径 → 参数对象类型

```ts
type RouteParams<Path extends string> =
    Path extends `${string}:${infer Param}/${infer Rest}`
        ? { [K in Param | keyof RouteParams<`/${Rest}`>]: string }
        : Path extends `${string}:${infer Param}`
          ? { [K in Param]: string }
          : {};

type P = RouteParams<'/users/:id/posts/:postId'>;
// { id: string; postId: string }
```

#### 3) 字符串拆分联合

```ts
type Split<S extends string, Sep extends string> =
    S extends `${infer Head}${Sep}${infer Tail}`
        ? [Head, ...Split<Tail, Sep>]
        : [S];

type Parts = Split<'a/b/c', '/'>; // ['a', 'b', 'c']
```

> 注意递归深度有上限：TS 对**尾递归条件类型**（带累加器参数）默认支持约 1000 层，而像上面 `CamelCase`、`Split` 这类**非尾递归**写法，实际在约 45～50 层左右就会触发 “Type instantiation is excessively deep”（`TS2589`）报错。处理超长字符串或超大联合时应尽量改写为尾递归或控制输入规模。

### 7.6 `const` 类型参数与推导式类型谓词

#### `const` 类型参数（TS 5.0）

以前想让函数调用处自动保留字面量，得让调用方自己写 `as const`；现在可以在**类型参数声明**里写 `const`（`const T`），由函数作者替调用方加：

```ts
declare function defineRoutes<const T extends readonly string[]>(routes: T): T;

const routes = defineRoutes(['/home', '/about']);
// routes 的类型是 readonly ['/home', '/about']，而不是 string[]
```

- 只对数组、对象、字面量表达式生效，等同于在调用点注入 `as const`；
- 和 3.1 的 `as const` 是同一套机理，只是把决定权从调用方挪到了函数签名。

#### 推导式类型谓词（TS 5.5）

函数体足够简单、返回值用于收窄参数时，TS 5.5 能**自动把返回类型推断成类型谓词**，不用手写 `x is T`：

```ts
const raw: (string | null)[] = ['a', null, 'b'];
const clean = raw.filter((s) => s !== null);
// TS 5.5 自动推断回调为 (s: string | null) => s is string，clean 是 string[]
```

- 5.5 之前必须写成 `raw.filter((s): s is string => s !== null)`，或者写 `filter(Boolean)`——但 `Boolean` 不会收窄类型，出来还是 `(string | null)[]`；
- 限制：只有函数体是简单布尔表达式（`!==`、`!= null`、`typeof`、`instanceof` 等）才会推断；逻辑复杂或用间接函数时需要回到手写谓词。

### 7.7 `asserts` 断言函数

类型谓词 `x is T` 返回 `boolean`，只能在 `if` 分支里收窄；而 `asserts x is T` 声明“**如果这个函数没抛异常，那 x 一定就是 T**”，调用之后**后面整个作用域**都会被收窄：

```ts
function assertIsString(value: unknown): asserts value is string {
    if (typeof value !== 'string') {
        throw new TypeError(`expected string, got ${typeof value}`);
    }
}

function upper(value: unknown): string {
    assertIsString(value);
    return value.toUpperCase(); // ✅ 这里 value 已被收窄为 string
}
```

三种签名写法对比：

| 写法                             | 返回值                 | 调用后收窄范围                                               |
| :------------------------------- | :--------------------- | :----------------------------------------------------------- |
| `(x: unknown): x is T`         | `boolean`            | 仅在 `if` / 三目 / `&&` 分支                             |
| `(x: unknown): asserts x is T` | `void`（失败抛异常） | 调用点之后的整个作用域                                       |
| `(x: unknown): asserts x`      | `void`（失败抛异常） | 断言为真值（排除 `null` / `undefined` / `0` / `''`） |

- 必须写成带显式类型标注的 `function` 声明或已标注类型的变量，不能让编译器自动推断，否则调用点无法收窄；
- 只在直接调用时生效，`arr.forEach(assertIsString)` 这类传引用的场景不会收窄 `arr` 元素类型。

### 7.8 类型编程的边界：什么时候该停手

类型体操很爽，但它在支付**真实的编译成本**，写之前先问三个问题：

1. **编译器和 IDE 会不会变慢**：递归类型处理大联合、深嵌套对象时，会拖慢 `tsc` 和编辑器补全，严重时触发 `TS2589`（类型实例化过深）。对策：优先用 `interface` 声明对象形状（错误信息更短、比较更快）、用 7.3 的变型标注、限制递归输入规模、能用枚举/常量映射就别用递归条件类型。
2. **报错信息还看不看得懂**：层层嵌套的条件类型报错会指向类型内部，而不是调用处。给复杂类型留一个“简单名字”（`type Foo = ...`）能让报错指向 `Foo`。
3. **该不该把校验搬到运行时**：外部输入（JSON、表单、接口参数）在编译期只是 `unknown`，类型体操算不出真实数据。运行时校验请用 zod / valibot 这类 schema 库，再从 schema 反推类型（`z.infer`）；类型系统只做“推导 + 编译期约束”。
4. **类比 C++**：这和模板元编程的“编译期爆炸”是同一类工程问题——能力很强，但要在可读性、编译时间、维护成本之间权衡。大多数业务代码只需要第 3、4 章的常用工具类型就够了。

---

## 8. 声明文件与工程化进阶

### 8.1 `namespace`、声明合并与模块增强

#### `namespace` 与声明合并

`namespace` 是早期（ESM 之前）用来组织代码的方式，现在新代码基本不用，但读老代码、`.d.ts` 和 UMD 库时一定会遇到。它和 `interface` 都支持**同名声明自动合并**：

```ts
// 1) 同名 interface 自动合并
interface Config {
    baseUrl: string;
}
interface Config {
    timeout?: number;
}
// 合并结果：{ baseUrl: string; timeout?: number }

// 2) 函数 + namespace 合并（经典的 jQuery / 工具库风格）
function createClient(url: string): void {
    /* ... */
}
namespace createClient {
    export interface Options {
        timeout?: number;
    }
}
// 外部可以写成 createClient.Options
```

#### 模块增强（Module Augmentation）

给第三方库的现有接口打补丁（比如给 Express 的 `Request` 挂登录用户）：

```ts
import 'express';

declare module 'express-serve-static-core' {
    interface Request {
        userId?: string;
    }
}
```

- 只能增强**已导出的 `interface`**，不能改动函数、常量或未导出的内部结构；
- 文件里必须有 `import` / `export`（是模块），`declare module` 才是增强而不是“新建外部模块声明”；
- 常见其他场景：给 `vue-router` 的 `RouteMeta` 加字段、给 `next-auth` 的 `Session` 加自定义字段。

### 8.2 手写 `.d.ts`：ambient 声明、`declare global` 与 `typeof import`

`.d.ts` 相当于 C++ 的 `.h`：只放**声明**不放实现，运行时会被完全擦除。里面所有顶层声明默认带 `declare`。

```ts
// 1) 给静态资源声明类型（Vite 项目里常见）
declare module '*.svg' {
    const content: string;
    export default content;
}

// 2) 给全局变量 / Window 补类型
// 注意：需要用 export {} 把文件变成模块，declare global 才合法
export {};

declare global {
    interface Window {
        __APP_VERSION__: string;
    }
}

// 3) 复用另一个模块的完整类型
type ConfigModule = typeof import('./config');

// 4) 纯类型再导出（配合 verbatimModuleSyntax，确保运行时零残留）
export type * from './types';
```

- `declare const` / `declare function` / `declare class`：只声明存在，不生成代码；
- `tsconfig` 的 `skipLibCheck: true` 会跳过所有 `.d.ts` 内部的类型检查，能显著提速，自己手写的 `.d.ts` 仍要单独验证；
- 只有导入了某个 `.d.ts`（或放在 `include` 里）它才生效，忘记引入是“声明不生效”的首要原因。

### 8.3 `tsc --build` 与 project references

monorepo 里每个包独立配置 `tsconfig`，用 project references 告诉 `tsc` 包之间的依赖关系：

```json
// packages/shared/tsconfig.json
{
  "compilerOptions": {
    "composite": true,
    "declaration": true,
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src"]
}

// packages/app/tsconfig.json
{
  "compilerOptions": {
    "composite": true,
    "outDir": "dist"
  },
  "references": [{ "path": "../shared" }]
}
```

- 在仓库根目录执行 `tsc -b`（build）：按依赖图拓扑顺序编译，未改动的项目直接跳过，增量信息存在 `.tsbuildinfo`；`tsc -b --clean` 清掉产物；
- 被引用的项目必须开 `composite: true`，并且会强制生成 `.d.ts`；
- 加上 `declarationMap: true` 后，在 `app` 里 Ctrl+点击 `shared` 的类型能跳回 `shared/src` 的源码，而不是停在 `.d.ts`；
- **类比 C++**：每个 project reference 就是 CMake 里的一个 target，`tsc -b` 相当于 ninja 的增量构建图。

### 8.4 `isolatedDeclarations`、`erasableSyntaxOnly` 与 Node 原生类型擦除

新工具链（esbuild、swc、oxc、Node 内置类型擦除）按**单文件**转译，不做跨文件类型分析，因此社区出现了两个新开关来约束代码写法：

#### `isolatedDeclarations: true`（TS 5.5）

要求所有导出符号都有**显式类型标注**，这样单文件转译器不用分析函数体就能直接生成 `.d.ts`：

```ts
// ❌ 返回类型依赖函数体推断，单个文件无法独立生成声明
export function add(a: number, b: number) {
    return a + b;
}

// ✅ 显式标注后 esbuild / swc 都能直接产出 .d.ts
export function add(a: number, b: number): number {
    return a + b;
}
```

#### `erasableSyntaxOnly: true`（TS 5.8）

禁止**会生成运行时代码**的 TS 语法，只允许“纯类型擦除”：

```ts
enum Status { Active, Closed }         // ❌ 会生成运行时对象
namespace Legacy { export const x = 1; } // ❌ 会生成 IIFE
class Foo {
    constructor(private id: number) {}  // ❌ 参数属性会生成 this.id = id
}
import x = require('fs');               // ❌ CJS 写法
```

- 背景：Node 22.18+ / 23.6+ 默认开启类型擦除，直接 `node src/index.ts` 就能运行；它只会**把类型标注当文本删掉**，不会把 `enum`、`namespace`、参数属性翻译成 JS，所以这些语法会直接报错；
- 替代方案：`enum` → `as const` 对象 + 联合类型（3.1）；参数属性 → 显式字段声明 + 构造函数赋值；`import =` → 标准 ESM `import`；
- 配合 6.2 的 `verbatimModuleSyntax`，一套“可直接被 Node / 打包器执行”的现代 TS 写法就齐了。

### 8.5 类型测试：`@ts-expect-error` 与 `expectTypeOf`

类型代码也要有测试，否则重构后类型悄悄退化成 `any` 也没人发现。

```ts
// 1) 否定测试：这一行必须编译报错；如果不报错，@ts-expect-error 自己会报错
// @ts-expect-error 数字不能传给字符串参数
add(1, '2');

// 2) 断言精确类型（vitest 内置，也提供 assertType）
import { expectTypeOf } from 'vitest';

expectTypeOf(parseUser(raw)).toEqualTypeOf<{ id: number; name: string }>();
```

还可以用纯类型层断言（不依赖测试框架）：

```ts
type Equal<A, B> =
    (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
        ? true
        : false;
type Expect<T extends true> = T;

type _ = Expect<Equal<CamelCase<'user_id'>, 'userId'>>; // 不等时这一行直接编译报错
```

- `@ts-expect-error` 比 `@ts-ignore` 安全：前者要求“下一行确实有错误”，没有反而报错，防止修复后残留无效注释；
- `Equal` 为什么不用 `A extends B ? (B extends A ? true : false) : false`：互相 `extends` 会放过 `any`、`unknown` 的差异以及可选/只读修饰符差异；上面那套函数签名相等技巧能精确区分；
- 运行方式：把类型测试文件纳入 `tsc --noEmit`，或者 `vitest --typecheck`。

### 8.6 typescript-eslint 类型感知规则

普通 ESLint 只做语法检查；**类型感知规则（type-aware linting）** 会加载 TS 类型信息，能抓住一整类异步 / 空值 bug。开启方式：

```json
// eslint 配置里的 parserOptions
{
  "parserOptions": { "projectService": true }
}
```

常用规则：

```ts
// @typescript-eslint/no-floating-promises
void runPollCycle(); // ✅ 显式声明“故意不等待”
sendEmail();         // ❌ 报错：忘了 await 或 void

// @typescript-eslint/no-misused-promises
setTimeout(async () => { // ❌ 把返回 Promise 的回调传给了忽略返回值的 API
    await flush();
}, 100);

// @typescript-eslint/switch-exhaustiveness-check
switch (shape.kind) { /* 漏 case 直接报错，与 7.1 的 never 兜底双保险 */ }

// @typescript-eslint/no-unnecessary-condition
const debug = false;
if (debug) { /* ❌ 这个条件永远为 false；依赖 strictNullChecks 的类型信息 */ }

// @typescript-eslint/consistent-type-imports
import { type User, createUser } from './user'; // 强制类型导入写法，配合 6.2 verbatimModuleSyntax
```

- 类型感知规则更慢（需要启动 TS 程序），但能捕获 `no-floating-promises`（5.3 / 5.5 的未处理拒绝）、`no-misused-promises`（异步异常吞进定时器）、`no-unnecessary-condition`（收窄后的死分支）这类纯语法规则看不到的问题；
- 通常与 `no-explicit-any`、`no-unsafe-*` 系列一起用，配合 8.5 的 `@ts-expect-error` 把 `any` 挡在边界之外。

---

## 9. 运行时与元编程进阶

### 9.1 `Proxy` 与 `Reflect`

`Proxy` 可以拦截对象上的属性读取、赋值、删除、遍历等操作，用于实现默认值兜底、访问日志、响应式系统：

```ts
const defaults = { timeout: 3000, retries: 2 };

function withDefaults<T extends object>(target: T): T {
    return new Proxy(target, {
        get(obj, key, receiver) {
            if (Reflect.has(obj, key)) {
                return Reflect.get(obj, key, receiver);
            }
            return defaults[key as keyof typeof defaults];
        },
    });
}

const cfg = withDefaults({ timeout: 1000 } as { timeout: number; retries: number });
cfg.timeout; // 1000
cfg.retries; // 2（来自默认值）
```

- `Reflect` 是 `Proxy` trap 的“原生默认实现”：`Reflect.get(obj, key, receiver)` 正确传递 `receiver`（涉及继承访问器时很重要），`Reflect.has` / `Reflect.set` 返回布尔值，与 Proxy 的返回值约定一致；
- **Proxy invariant**：如果 target 上有不可配置的自有属性，trap 必须返回一致的结果，否则运行时会抛 `TypeError`；
- 坑：`Proxy` 有性能开销且调试时对象打印不直观；**TS 的静态类型不会感知 trap 的额外行为**（上面 `cfg.retries` 静态上仍是必填字段，默认值只在运行时生效），所以类型声明要和实际行为对齐；
- 典型使用者：Vue 3 响应式系统、Immer、MobX。C++ 没有等价的运行时属性拦截机制，最接近的是运算符重载 + 虚拟函数表，但那是编译期静态绑定的。

### 9.2 `WeakMap` / `WeakSet`：弱引用关联数据

`WeakMap` 的 key 必须是对象，且 key 被垃圾回收后条目自动消失，非常适合“给外部对象挂内部状态 / 缓存”而不阻止其回收：

```ts
interface SessionData {
    lastSeen: number;
}

const sessions = new WeakMap<object, SessionData>();

function touch(user: object): void {
    const prev = sessions.get(user);
    sessions.set(user, { lastSeen: prev ? prev.lastSeen + 1 : 1 });
}
```

- 不可遍历：没有 `.keys()` / `.size` / 迭代器，这是弱引用语义的必然结果（不然会暴露即将被回收的 key）；
- 对比 C++ `std::weak_ptr`：都不阻止对象销毁，但实现机制不同——`WeakMap` 是**弱键哈希表**，不是引用计数；JS 里不用担心循环引用，交给 GC 处理；
- `WeakSet` 同理，常用来标记“已访问 / 已处理”的对象集合，避免强引用导致内存泄漏；
- 类内部优先用原生私有字段 `#field`（更安全、不污染实例），库代码要给**外部传入的不可控对象**挂数据时才用 `WeakMap`。

### 9.3 同步 Generator 与 Iterator 协议

`function*` 生成的是**惰性序列**：调用函数体不执行，只有每次 `.next()` 或 `for...of` 迭代时才推进到下一个 `yield`：

```ts
function* range(start: number, end: number): Generator<number> {
    for (let i = start; i < end; i++) {
        yield i;
    }
}

for (const n of range(0, 3)) {
    console.log(n); // 0 1 2
}

// 可以像管道一样组合，每一步都惰性求值
function* map<T, U>(source: Iterable<T>, fn: (x: T) => U): Generator<U> {
    for (const x of source) yield fn(x);
}

function* take<T>(source: Iterable<T>, count: number): Generator<T> {
    let i = 0;
    for (const x of source) {
        if (i++ >= count) return;
        yield x;
    }
}
```

- **协议**：任何实现 `[Symbol.iterator]()` 返回 `{ next(): { value, done } }` 的对象都能被 `for...of` 遍历；`Generator` 自带这个协议，所以写 `Iterable` 很简单；
- 惰性意味着可以表示**无限序列**（配合 `take` 截断），也避免一次性分配大数组；`yield*` 可以委托给另一个迭代器；
- `for...of` 被 `break` / `throw` / `return` 提前中断时，引擎会调用迭代器的 `.return()`，generator 内的 `finally` 会执行——相当于 2.7 的 `using` 在迭代器层面的自动清理；
- 5.3 的 `async function*` 是它的异步版本，`for await...of` 消费；
- C++ 类比：C++20 的协程 + `std::views` 的惰性 range（`range` / `map` / `take` 几乎一一对应）。

### 9.4 `Error` 子类化与 `AggregateError`

```ts
class AppError extends Error {
    constructor(
        message: string,
        readonly code: string,
        options?: ErrorOptions,
    ) {
        super(message, options);   // options.cause 保留底层原始错误
        this.name = new.target.name;
    }
}

try {
    throw new AppError('timeout', 'E_TIMEOUT', { cause: timeoutErr });
} catch (err: unknown) {
    if (err instanceof AppError) {
        console.error(err.code, err.message, err.cause);
    }
}
```

- ES2022 的 `ErrorOptions.cause` 是官方错误链写法（5.5 已经推荐过）；`AggregateError` 用于打包多个错误（`Promise.any` 全部失败时抛的就是它）：
  ```ts
  const agg = new AggregateError([err1, err2], 'all failed');
  agg.errors; // [err1, err2]
  ```
- `this.name = new.target.name` 让子类自动获得正确名称，无需每个子类手写；
- 继承原生 `Error` 在 ES5 目标下是历史坑（原型链断开导致 `instanceof` 失效），从 `target: es2015`（ES6 原生 `class`）起就已无需担心；现代项目选 `es2022` 以上主要是为了使用 `ErrorOptions.cause`（ES2022）和 `AggregateError`（ES2021）等标准库特性；
- 为什么不直接 `throw new Error('...')`：自定义错误类能配合 `instanceof` 做精准捕获和错误码判断，比字符串匹配消息可靠得多。

### 9.5 动态 `import()` 与按需加载

```ts
async function loadParser(): Promise<(input: string) => unknown> {
    const mod = await import('./parser.js');
    return mod.parse;
}

// 模块命名空间的类型与静态 import 完全一致
type ParserModule = typeof import('./parser');
```

- `import()` 返回 `Promise<ModuleNamespace>`，可用于：路由级代码分割、按需加载大依赖（如 PDF 解析器）、可选功能开关、打破模块循环依赖；
- 类型系统和静态 `import` 完全共享，不需要额外声明（`typeof import('./parser')` 也是 8.2 里提到的手写 `.d.ts` 技巧）；
- 失败（网络错误、模块不存在）会让 Promise reject，记得 `try/catch`（5.5）；
- 在 `moduleResolution: "nodenext"` 下，动态导入的相对路径也要带 `.js` 后缀，与静态导入规则一致（6.2）；
- C++ 类比：类似 `dlopen` / 延迟链接，但由打包器统一管理依赖图并自动拆分 chunk。
