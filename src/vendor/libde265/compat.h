/* This wasm target has no threads. The decoder runs with zero worker threads,
   so these only need to exist, not to work. */
#pragma once
#include <__config>
#include <utility>
namespace std {
struct mutex { void lock() {} void unlock() {} bool try_lock() { return true; } };
template <class M> struct lock_guard { lock_guard(M&) {} };
template <class M> struct unique_lock { unique_lock() {} unique_lock(M&) {} void lock() {} void unlock() {} };
struct condition_variable {
  void notify_all() {} void notify_one() {}
  template <class... A> void wait(A&&...) {}
};
struct thread {
  thread() {}
  template <class F, class... A> explicit thread(F&&, A&&...) {}
  bool joinable() const { return false; } void join() {}
};
}
#include <stdlib.h>
static inline void* memalign(size_t a, size_t n) { void* p = nullptr; return posix_memalign(&p, a < sizeof(void*) ? sizeof(void*) : a, n) ? nullptr : p; }
