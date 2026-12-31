// quickjs-wasi 定义类时就会读取此键，因此必须在它加载前补齐，且只在隔离 Worker 内执行。
if (!Symbol.dispose) Object.defineProperty(Symbol, 'dispose', { value: Symbol('Symbol.dispose') })
