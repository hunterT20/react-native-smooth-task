/**
 * NavigationCoordinator unit tests — hand-built NavigationTreeState
 * fixtures, injected FakeTimerHost. No real navigators are mounted.
 */

import { createNavigationCoordinator } from '../../../src/navigation/NavigationCoordinator';
import type { MissingAdapterPolicy } from '../../../src/navigation/types';
import { FakeTimerHost, appTree, createRecordingSink, nav, route } from './helpers';

function setup(deps?: { stallWarningMs?: number; missingAdapterPolicy?: MissingAdapterPolicy }) {
  const timers = new FakeTimerHost();
  const sink = createRecordingSink();
  const coordinator = createNavigationCoordinator({
    diagnostics: sink,
    timers,
    ...(deps?.stallWarningMs !== undefined ? { stallWarningMs: deps.stallWarningMs } : {}),
    ...(deps?.missingAdapterPolicy !== undefined
      ? { missingAdapterPolicy: deps.missingAdapterPolicy }
      : {}),
  });
  return { coordinator, timers, sink };
}

describe('initial state & readiness', () => {
  it('starts not-ready, ignores null/undefined, flips ready on first state', () => {
    const { coordinator } = setup();
    expect(coordinator.ready).toBe(false);
    expect(coordinator.navigatorCount).toBe(0);
    expect(coordinator.getRouteStatus('home-feed')).toEqual({
      exists: false,
      focusedOnPath: false,
      hasPendingTransition: false,
      settled: false,
      focusEpoch: 0,
    });

    coordinator.setNavigationState(null);
    coordinator.setNavigationState(undefined);
    expect(coordinator.ready).toBe(false);

    coordinator.setNavigationState(appTree());
    expect(coordinator.ready).toBe(true);
  });

  it('treats {routes: []} as a real delivery (ready, nothing exists)', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState({ routes: [] });
    expect(coordinator.ready).toBe(true);
    expect(coordinator.getRouteStatus('anything').exists).toBe(false);
    expect(coordinator.isEligible('route:anything')).toBe(false);
    expect(coordinator.isEligible('app')).toBe(true);
  });

  it('leaf route on the focused path is settled; unfocused siblings are not', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree());

    // focused chain: <root> → tabs → tab-home → home-feed
    for (const key of ['tabs', 'tab-home', 'home-feed']) {
      const status = coordinator.getRouteStatus(key);
      expect(status.settled).toBe(true);
      expect(status.focusedOnPath).toBe(true);
      expect(status.exists).toBe(true);
    }
    // off-path routes exist but are not focused/settled
    for (const key of ['settings', 'tab-orders', 'home-post', 'orders-list', 'orders-detail']) {
      const status = coordinator.getRouteStatus(key);
      expect(status.exists).toBe(true);
      expect(status.focusedOnPath).toBe(false);
      expect(status.settled).toBe(false);
    }
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
    expect(coordinator.isEligible('route:orders-list')).toBe(false);
  });
});

describe('push transitions', () => {
  it('transitionStarted opens a barrier; transitionFinished on the destination closes it', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);

    // Push 'home-post' inside HomeStack: barrier on navNode 'tab-home'.
    coordinator.transitionStarted('home-feed');
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(false);
    // Sibling route on the same navNode is also blocked.
    expect(coordinator.getRouteStatus('home-post').hasPendingTransition).toBe(true);
    // A route on a different navigator is NOT blocked by this barrier
    // (orders-list is unfocused anyway — check hasPendingTransition directly).
    expect(coordinator.getRouteStatus('orders-list').hasPendingTransition).toBe(false);

    // transitionFinished fires on the destination route key, not the origin.
    coordinator.transitionFinished('home-post');
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(false);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);

    expect(sink.byCode('barrier-opened')).toHaveLength(1);
    expect(sink.byCode('barrier-opened')[0]?.details?.['navNodeId']).toBe('tab-home');
    expect(sink.byCode('barrier-closed')).toHaveLength(1);
  });
});

describe('pop transitions (tombstone resolution)', () => {
  it('resolves a popped route via tombstone; destination transitionFinished closes', () => {
    const { coordinator, sink } = setup();
    // Root stack: [tabs, modal] — modal pushed on top.
    coordinator.setNavigationState(
      nav(
        [route('tabs', 'MainTabs', nav([route('tab-home', 'Home')], 0)), route('modal', 'Modal')],
        1
      )
    );
    expect(coordinator.getRouteStatus('modal').settled).toBe(true);

    // Pop dispatches the state update BEFORE the transition events.
    coordinator.setNavigationState(
      nav([route('tabs', 'MainTabs', nav([route('tab-home', 'Home')], 0))], 0)
    );
    expect(coordinator.getRouteStatus('modal').exists).toBe(false);
    expect(coordinator.getRouteStatus('modal').settled).toBe(false);

    // transitionStarted for the now-gone route resolves via the tombstone.
    coordinator.transitionStarted('modal');
    expect(coordinator.getRouteStatus('tabs').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('tabs').settled).toBe(false);

    // transitionFinished arrives on the DESTINATION ('tabs'), a sibling of
    // the closing route on navNode '<root>' — must close the same barrier.
    coordinator.transitionFinished('tabs');
    expect(coordinator.getRouteStatus('tabs').hasPendingTransition).toBe(false);
    expect(coordinator.getRouteStatus('tabs').settled).toBe(true);
    expect(sink.byCode('dropped-event')).toHaveLength(0);
  });
});

describe('gesture cancellation', () => {
  it('keeps the barrier open until the recovery transitionFinished — never auto-releases', () => {
    const { coordinator, timers } = setup({ stallWarningMs: 4000 });
    coordinator.setNavigationState(appTree());

    coordinator.transitionStarted('home-feed');
    coordinator.gestureCancelled('home-feed'); // mark for recovery
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);

    // Even far past the stall window the barrier stays open (warn only).
    timers.advance(60_000);
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(false);

    coordinator.transitionFinished('home-feed'); // recovery animation ends
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });

  it('opens a gesture-recovery barrier when none is open yet', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    coordinator.gestureCancelled('home-feed');
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);
    expect(sink.byCode('barrier-opened')[0]?.details?.['reason']).toBe('gesture-recovery');
    coordinator.transitionFinished('home-feed');
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });
});

describe('nested navigators', () => {
  it('a barrier on the parent stack blocks the child route', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(
      nav([route('parent', 'Parent', nav([route('child', 'Child')], 0))], 0)
    );
    expect(coordinator.getRouteStatus('child').settled).toBe(true);

    coordinator.transitionStarted('parent'); // barrier on '<root>' — ancestor of child
    expect(coordinator.getRouteStatus('child').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('child').settled).toBe(false);

    coordinator.transitionFinished('parent');
    expect(coordinator.getRouteStatus('child').settled).toBe(true);
  });

  it('a barrier in a sibling stack does NOT block the route', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ tabIndex: 0 }));
    // Orders stack transition — navNode 'tab-orders', not on home-feed's path.
    coordinator.transitionStarted('orders-list');
    expect(coordinator.getRouteStatus('orders-list').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(false);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });
});

describe('focus & focusEpoch', () => {
  it('focuses through tabs; switching index moves focus', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ tabIndex: 0 }));
    expect(coordinator.getRouteStatus('orders-list').focusedOnPath).toBe(false);

    coordinator.setNavigationState(appTree({ tabIndex: 1 }));
    expect(coordinator.getRouteStatus('orders-list').focusedOnPath).toBe(true);
    expect(coordinator.getRouteStatus('orders-list').settled).toBe(true);
    expect(coordinator.getRouteStatus('home-feed').focusedOnPath).toBe(false);
  });

  it('focusEpoch increments on refocus edges but not on barrier churn', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ tabIndex: 0 }));
    expect(coordinator.getRouteStatus('home-feed').focusEpoch).toBe(1);

    // barrier churn while focused — no epoch bump
    coordinator.transitionStarted('home-feed');
    coordinator.transitionFinished('home-feed');
    expect(coordinator.getRouteStatus('home-feed').focusEpoch).toBe(1);

    // blur → refocus bumps the epoch
    coordinator.setNavigationState(appTree({ tabIndex: 1 }));
    coordinator.setNavigationState(appTree({ tabIndex: 0 }));
    expect(coordinator.getRouteStatus('home-feed').focusEpoch).toBe(2);
  });

  it('routeFocused/routeBlurred are hints only — status comes from the tree', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree());
    const listener = jest.fn();
    coordinator.subscribe(listener);
    listener.mockClear();

    coordinator.routeBlurred('home-feed');
    expect(coordinator.getRouteStatus('home-feed').focusedOnPath).toBe(true);
    coordinator.routeFocused('orders-list');
    expect(coordinator.getRouteStatus('orders-list').focusedOnPath).toBe(false);
    // hints are not eligibility-affecting — no broadcast
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('reset/replace — navNode purge', () => {
  it('purges a navNode with zero members: closes barriers, drops tombstones', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree({ tabIndex: 1 }));
    coordinator.transitionStarted('orders-list'); // open barrier on 'tab-orders'
    expect(coordinator.getRouteStatus('orders-list').hasPendingTransition).toBe(true);

    // Reset removes the Orders tab entirely — navNode 'tab-orders' dies.
    coordinator.setNavigationState(
      nav(
        [
          route(
            'tabs',
            'MainTabs',
            nav([route('tab-home', 'Home', nav([route('home-feed', 'Feed')], 0))], 0)
          ),
          route('settings', 'Settings'),
        ],
        0
      )
    );

    // Barrier auto-closed on purge; tombstones for its routes dropped.
    const closed = sink.byCode('barrier-closed');
    expect(closed.some((e) => e.details?.['closeReason'] === 'navnode-purged')).toBe(true);
    expect(coordinator.getRouteStatus('orders-list').exists).toBe(false);
    // Its focus epoch was purged too.
    expect(coordinator.getRouteStatus('orders-list').focusEpoch).toBe(0);

    // A transitionStarted for the purged route no longer resolves → buffered.
    coordinator.transitionStarted('orders-list');
    expect(sink.byCode('event-buffered').some((e) => e.routeKey === 'orders-list')).toBe(true);
    // …and nothing is blocked: the tree's focused leaf stays settled.
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });

  it('emptying the root purges <root> barriers too', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(nav([route('a'), route('b')], 0));
    coordinator.transitionStarted('a');
    expect(coordinator.getRouteStatus('a').hasPendingTransition).toBe(true);

    coordinator.setNavigationState({ routes: [] });
    expect(
      sink.byCode('barrier-closed').some((e) => e.details?.['closeReason'] === 'navnode-purged')
    ).toBe(true);
    expect(coordinator.getRouteStatus('a').exists).toBe(false);
  });
});

describe('deep-link (single-shot state)', () => {
  it('settles the focused leaf directly — no deadlock', () => {
    const { coordinator } = setup();
    // One-shot tree as if restored from a link: several levels already focused.
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 1 }));
    expect(coordinator.ready).toBe(true);
    expect(coordinator.getRouteStatus('orders-detail').settled).toBe(true);
    expect(coordinator.getRouteStatus('orders-list').focusedOnPath).toBe(false);
    expect(coordinator.isEligible('route:orders-detail')).toBe(true);
  });
});

describe('app state', () => {
  it('route scopes require appActive; app scopes never do', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    expect(coordinator.isEligible('route:home-feed')).toBe(true);

    coordinator.setAppActive(false);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(false);
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    expect(coordinator.isEligible('app')).toBe(true);
    expect(coordinator.isEligible('app:background-sync')).toBe(true);

    coordinator.setAppActive(true);
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
    expect(sink.byCode('app-state')).toHaveLength(2);
  });
});

describe('same-named navigators in different subtrees', () => {
  it('navNodeIds derive from parent keys — no collision', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(
      nav(
        [
          route('branch-a', 'BranchA', nav([route('a-home', 'Home')], 0)),
          route('branch-b', 'BranchB', nav([route('b-home', 'Home')], 0)),
        ],
        0
      )
    );
    coordinator.transitionStarted('a-home'); // barrier on 'branch-a' only
    expect(coordinator.getRouteStatus('a-home').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('b-home').hasPendingTransition).toBe(false);
  });
});

describe('stall detection', () => {
  it('warns once per barrier open longer than stallWarningMs', () => {
    const { coordinator, timers, sink } = setup({ stallWarningMs: 4000 });
    coordinator.setNavigationState(appTree());
    coordinator.transitionStarted('home-feed');

    timers.advance(3999);
    expect(sink.byCode('stalled-transition')).toHaveLength(0);
    timers.advance(1);
    expect(sink.byCode('stalled-transition')).toHaveLength(1);
    expect(sink.byCode('stalled-transition')[0]?.level).toBe('warn');
    expect(sink.byCode('stalled-transition')[0]?.details?.['navNodeId']).toBe('tab-home');

    // exactly once per barrier — and the barrier is STILL open (detection only)
    timers.advance(60_000);
    expect(sink.byCode('stalled-transition')).toHaveLength(1);
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);
  });

  it('does not warn when the barrier closes in time', () => {
    const { coordinator, timers, sink } = setup({ stallWarningMs: 100 });
    coordinator.setNavigationState(appTree());
    coordinator.transitionStarted('home-feed');
    timers.advance(50);
    coordinator.transitionFinished('home-feed');
    timers.advance(10_000);
    expect(sink.byCode('stalled-transition')).toHaveLength(0);
  });
});

describe('buffered transition events', () => {
  it('buffers an event for an unresolvable key and replays it on next state', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(nav([route('a')], 0));

    coordinator.transitionStarted('later-route'); // not in the tree yet
    expect(sink.byCode('event-buffered')).toHaveLength(1);
    expect(coordinator.getRouteStatus('a').hasPendingTransition).toBe(false);

    coordinator.setNavigationState(nav([route('a'), route('later-route')], 1));
    // replayed → barrier opened on '<root>'
    expect(coordinator.getRouteStatus('a').hasPendingTransition).toBe(true);
    coordinator.transitionFinished('a');
    expect(coordinator.getRouteStatus('a').hasPendingTransition).toBe(false);
    // 'later-route' is the focused leaf (index 1) → settles once unblocked
    expect(coordinator.getRouteStatus('later-route').settled).toBe(true);
  });

  it('drops a buffered event after ~2s with a dropped-event warning', () => {
    const { coordinator, timers, sink } = setup();
    coordinator.setNavigationState(nav([route('a')], 0));
    coordinator.transitionStarted('ghost-route');
    timers.advance(1999);
    expect(sink.byCode('dropped-event')).toHaveLength(0);
    timers.advance(1);
    expect(sink.byCode('dropped-event')).toHaveLength(1);
    expect(sink.byCode('dropped-event')[0]?.level).toBe('warn');
    expect(sink.byCode('dropped-event')[0]?.routeKey).toBe('ghost-route');

    // A later state containing the key does NOT apply the dropped event.
    coordinator.setNavigationState(nav([route('a'), route('ghost-route')], 0));
    expect(coordinator.getRouteStatus('a').hasPendingTransition).toBe(false);
  });
});

describe('transitionFinished with no open barrier', () => {
  it('is a debug no-op', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    coordinator.transitionFinished('home-feed');
    expect(sink.byCode('no-open-barrier')).toHaveLength(1);
    expect(sink.byCode('barrier-closed')).toHaveLength(0);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });
});

describe('missing-adapter policy', () => {
  describe('strict (default) — fail closed', () => {
    it('warns after the detection window but keeps route scopes gated', () => {
      const { coordinator, timers, sink } = setup();
      // During the grace window the coordinator still gates (navigation may
      // still be wiring).
      expect(coordinator.isEligible('route:anything')).toBe(false);

      timers.advance(2000);
      expect(sink.byCode('missing-adapter')).toHaveLength(1);
      expect(sink.byCode('missing-adapter')[0]?.level).toBe('warn');
      expect(sink.byCode('missing-adapter')[0]?.message).toContain('strict');

      // Route scopes must NEVER ungate without navigation evidence — a
      // miswired app fails closed instead of running work mid-transition.
      expect(coordinator.isEligible('route:anything')).toBe(false);
      expect(coordinator.isEligible('route:other')).toBe(false);
      // App scope is never gated by navigation either way.
      expect(coordinator.isEligible('app')).toBe(true);
      expect(coordinator.isEligible('weird:scope')).toBe(true);

      // warn is one-time even across repeated queries
      expect(sink.byCode('missing-adapter')).toHaveLength(1);
    });

    it('does not re-warn or churn timers after firing once', () => {
      const { coordinator, timers, sink } = setup();
      coordinator.isEligible('route:x'); // arm
      timers.advance(2000);
      coordinator.isEligible('route:x');
      timers.advance(10000);
      coordinator.isEligible('route:x');
      expect(sink.byCode('missing-adapter')).toHaveLength(1);
    });

    it('gates normally once navigation wires up, even after warning', () => {
      const { coordinator, timers } = setup();
      coordinator.isEligible('route:x');
      timers.advance(2000);
      expect(coordinator.isEligible('route:x')).toBe(false);

      coordinator.registerNavigator({ instanceId: 'stack:root:1', kind: 'stack' });
      expect(coordinator.isEligible('route:x')).toBe(false);
      coordinator.setNavigationState(nav([route('x')], 0));
      expect(coordinator.isEligible('route:x')).toBe(true);
    });
  });

  describe('degraded (opt-in) — fail open', () => {
    it('declares missing-adapter after the detection window, then all scopes are eligible', () => {
      const { coordinator, timers, sink } = setup({ missingAdapterPolicy: 'degraded' });
      expect(coordinator.isEligible('route:anything')).toBe(false);

      timers.advance(2000);
      expect(sink.byCode('missing-adapter')).toHaveLength(1);
      expect(sink.byCode('missing-adapter')[0]?.level).toBe('warn');

      expect(coordinator.isEligible('route:anything')).toBe(true);
      expect(coordinator.isEligible('app')).toBe(true);
      expect(coordinator.isEligible('weird:scope')).toBe(true);

      coordinator.isEligible('route:other');
      expect(sink.byCode('missing-adapter')).toHaveLength(1);
    });

    it('exits degraded mode as soon as navigation wires up', () => {
      const { coordinator, timers } = setup({ missingAdapterPolicy: 'degraded' });
      coordinator.isEligible('route:x'); // arm the standalone check
      timers.advance(2000);
      expect(coordinator.isEligible('route:x')).toBe(true); // degraded

      coordinator.registerNavigator({ instanceId: 'stack:root:1', kind: 'stack' });
      expect(coordinator.isEligible('route:x')).toBe(false); // gated again

      // …and once state arrives, normal rules apply.
      coordinator.setNavigationState(nav([route('x')], 0));
      expect(coordinator.isEligible('route:x')).toBe(true);
    });
  });

  it('a navigator registering during the window prevents any missing-adapter signal', () => {
    for (const missingAdapterPolicy of ['strict', 'degraded'] as const) {
      const { coordinator, timers, sink } = setup({ missingAdapterPolicy });
      coordinator.isEligible('route:x'); // arm check
      timers.advance(1000);
      coordinator.registerNavigator({ instanceId: 'i1', kind: 'stack' });
      timers.advance(5000);
      expect(sink.byCode('missing-adapter')).toHaveLength(0);
      expect(coordinator.isEligible('route:x')).toBe(false);
    }
  });
});

describe('untracked routes & unknown scopes', () => {
  it('warns untracked-route once per key once ready', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    expect(coordinator.isEligible('route:ghost')).toBe(false);
    expect(coordinator.isEligible('route:ghost')).toBe(false);
    expect(sink.byCode('untracked-route')).toHaveLength(1);
    expect(sink.byCode('untracked-route')[0]?.routeKey).toBe('ghost');
    expect(coordinator.getRouteStatus('ghost').exists).toBe(false);
  });

  it('unknown scope prefixes are eligible with a one-time debug diagnostic', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    expect(coordinator.isEligible('custom:a')).toBe(true);
    expect(coordinator.isEligible('custom:b')).toBe(true);
    expect(sink.byCode('unknown-scope')).toHaveLength(1);
  });
});

describe('subscriptions', () => {
  it('broadcasts on eligibility-affecting changes; unsubscribe stops it', () => {
    const { coordinator } = setup();
    const listener = jest.fn();
    const unsubscribe = coordinator.subscribe(listener);

    coordinator.setNavigationState(appTree()); // 1
    coordinator.transitionStarted('home-feed'); // 2 (barrier open)
    coordinator.transitionFinished('home-feed'); // 3 (barrier close)
    coordinator.setAppActive(false); // 4
    coordinator.setAppActive(false); // no change → no broadcast
    coordinator.registerNavigator({ instanceId: 'i1', kind: 'stack' }); // 5
    coordinator.unregisterNavigator('i1'); // 6
    expect(listener).toHaveBeenCalledTimes(6);

    unsubscribe();
    coordinator.setAppActive(true);
    coordinator.setNavigationState(appTree());
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it('a throwing listener does not break the broadcast', () => {
    const { coordinator } = setup();
    const good = jest.fn();
    coordinator.subscribe(() => {
      throw new Error('boom');
    });
    coordinator.subscribe(good);
    expect(() => coordinator.setNavigationState(appTree())).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe('navigator registration', () => {
  it('tracks live instances and emits diagnostics', () => {
    const { coordinator, sink } = setup();
    coordinator.registerNavigator({ instanceId: 'i1', kind: 'stack', label: 'root' });
    coordinator.registerNavigator({ instanceId: 'i2', kind: 'tab' });
    expect(coordinator.navigatorCount).toBe(2);
    coordinator.unregisterNavigator('i1');
    expect(coordinator.navigatorCount).toBe(1);
    coordinator.unregisterNavigator('unknown'); // no-op
    expect(coordinator.navigatorCount).toBe(1);
    expect(sink.byCode('navigator-registered')).toHaveLength(2);
    expect(sink.byCode('navigator-unregistered')).toHaveLength(1);
  });
});

describe('dispose', () => {
  it('cancels timers and clears listeners; later calls are inert', () => {
    const { coordinator, timers, sink } = setup();
    coordinator.setNavigationState(appTree());
    coordinator.transitionStarted('home-feed'); // stall timer armed
    coordinator.isEligible('route:x'); // (also arms nothing — ready)
    const listener = jest.fn();
    coordinator.subscribe(listener);

    coordinator.dispose();
    listener.mockClear();
    timers.advance(60_000);
    expect(listener).not.toHaveBeenCalled();
    expect(sink.byCode('stalled-transition')).toHaveLength(0); // timer cancelled
    expect(timers.pendingCount).toBe(0);

    coordinator.setAppActive(false);
    coordinator.transitionFinished('home-feed');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('settling — the state→event ordering gap', () => {
  it('holds a freshly-focused route until transition events arrive (pop race)', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 })); // post focused
    // A wired navigator emits focus on mount — 'tab-home' is now observed.
    coordinator.routeFocused('home-post');

    // Pop: React Navigation delivers the state BEFORE transition events.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    // Without settling, 'home-feed' would release tasks here — mid-gap.
    expect(coordinator.getRouteStatus('home-feed').hasPendingTransition).toBe(true);
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(false);
    expect(coordinator.isEligible('route:home-feed')).toBe(false);

    // The late transitionStarted resolves via tombstone and takes over.
    coordinator.transitionStarted('home-post');
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(false);
    coordinator.transitionFinished('home-feed');
    expect(coordinator.getRouteStatus('home-feed').settled).toBe(true);
  });

  it('navNodes that never emitted events keep focus-only gating', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree());
    // No lifecycle events ever reached this navNode — it is treated as
    // unwired and a focus change settles immediately (no regression for
    // un-instrumented subtrees like tab bars).
    coordinator.setNavigationState(appTree({ tabIndex: 1 }));
    expect(coordinator.isEligible('route:orders-list')).toBe(true);
  });

  it('silence timeout releases settling and classifies the navNode non-animated', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.routeFocused('home-post');

    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    timers.advance(300);
    expect(coordinator.isEligible('route:home-feed')).toBe(true);

    // Learned non-animated: the next focus change does not wait again.
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    expect(coordinator.isEligible('route:home-post')).toBe(true);
  });

  it('offscreen silence does not poison a later visible transition', () => {
    const { coordinator, timers, sink } = setup();
    coordinator.setNavigationState(appTree()); // Home tab visible; Orders exists offscreen.
    coordinator.routeFocused('orders-detail'); // listener evidence once Orders mounts.

    // Cross-tab nested navigation can change Orders' selected route in the
    // same delivery that activates the tab. The navigator was offscreen at
    // dispatch time, so the lack of transition events is not proof that it
    // is non-animated.
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 1 }));
    expect(coordinator.isEligible('route:orders-detail')).toBe(false);
    timers.advance(300);
    expect(coordinator.isEligible('route:orders-detail')).toBe(true);
    expect(sink.byCode('settling-elapsed').at(-1)?.details?.wasVisible).toBe(false);

    // A later visible pop must still be gated across the state→event gap.
    // Regression: learning non-animated above skipped this gate entirely, so
    // every-focus/deferred tasks could start before transitionStart arrived.
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 0 }));
    expect(coordinator.isEligible('route:orders-list')).toBe(false);
    timers.advance(250); // native-stack events can cross the bridge late.
    expect(coordinator.isEligible('route:orders-list')).toBe(false);
    coordinator.transitionStarted('orders-detail');
    expect(coordinator.isEligible('route:orders-list')).toBe(false);
    coordinator.transitionFinished('orders-list');
    expect(coordinator.isEligible('route:orders-list')).toBe(true);
  });

  it('a later transition event re-classifies the navNode as animated', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.routeFocused('home-post');
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    timers.advance(300); // elapsed → classified non-animated
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    expect(coordinator.isEligible('route:home-post')).toBe(true);

    // This navNode DID animate after all — the misclassification heals.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-feed');

    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    expect(coordinator.isEligible('route:home-post')).toBe(false); // settling
    coordinator.transitionStarted('home-post');
    expect(coordinator.isEligible('route:home-post')).toBe(false); // barrier
    coordinator.transitionFinished('home-post');
    expect(coordinator.isEligible('route:home-post')).toBe(true);
  });

  it('a focus hint does not downgrade a non-animated navNode to observed', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.routeFocused('home-post');
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    timers.advance(300); // elapsed → classified non-animated

    coordinator.routeFocused('home-feed');
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    expect(coordinator.isEligible('route:home-post')).toBe(true);
    expect(timers.pendingCount).toBe(0);
  });

  it('purging a navNode resets its settling classification', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 1 }));
    coordinator.transitionStarted('orders-detail');
    coordinator.transitionFinished('orders-detail'); // 'tab-orders' is animated

    // Reset removes the Orders tab — navNode 'tab-orders' is purged.
    coordinator.setNavigationState(
      nav(
        [
          route(
            'tabs',
            'MainTabs',
            nav([route('tab-home', 'Home', nav([route('home-feed', 'Feed')], 0))], 0)
          ),
        ],
        0
      )
    );

    // Recreated with no lifecycle events: back to focus-only gating.
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 1 }));
    coordinator.setNavigationState(appTree({ tabIndex: 1, ordersIndex: 0 }));
    expect(coordinator.isEligible('route:orders-list')).toBe(true);
  });

  it('skips marking while a barrier already covers the navNode', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.transitionStarted('home-post'); // barrier on 'tab-home'
    // A focus change arriving mid-transition is covered by the barrier —
    // settling must not outlive it.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
  });

  it('broadcasts when a lone transitionFinished clears settling (no barrier)', () => {
    const { coordinator } = setup();
    const listener = jest.fn();
    coordinator.subscribe(listener);
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.routeFocused('home-post'); // 'tab-home' observed

    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    listener.mockClear();

    // transitionEnd arrives without a matching transitionStart — the
    // settle release must still reach the scheduler.
    coordinator.transitionFinished('home-post');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
    expect(listener).toHaveBeenCalled();
  });

  it('does not release settling on focus before transitionStart', () => {
    const { coordinator } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    // Known-animated navigator.
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-post');

    // Pop: state first. React Navigation may deliver `focus` BEFORE
    // `transitionStart` — it is not animation-settled evidence.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    coordinator.routeFocused('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(false);

    coordinator.transitionStarted('home-post');
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
  });

  it('gates an unobserved navNode once a navigator adapter is registered', () => {
    const { coordinator } = setup();
    coordinator.registerNavigator({ instanceId: 'stack:root:1', kind: 'stack' });
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));

    // No events yet — registration alone means the app CAN animate, so the
    // FIRST transition on this navNode is covered too.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
  });

  it('an animated navNode holds the gate past the short silence window', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-post'); // 'tab-home' is animated

    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    // A transitionStart arriving after 300ms must still find the gate up —
    // a released task could not be un-run otherwise.
    timers.advance(300);
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    coordinator.transitionStarted('home-post'); // late, but covered
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
  });

  it('animated navNode: stall-window silence warns and releases, but stays animated', () => {
    const { coordinator, timers, sink } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-post'); // animated

    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    timers.advance(4000); // stallWarningMs — pathological event loss
    expect(sink.byCode('settling-unresolved')).toHaveLength(1);
    expect(coordinator.isEligible('route:home-feed')).toBe(true);

    // Still animated — the next focus change is gated again, not skipped.
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    expect(coordinator.isEligible('route:home-post')).toBe(false);
    coordinator.transitionStarted('home-feed');
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-post')).toBe(true);
  });

  it('focus events do not release or downgrade an animated navNode', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-post'); // animated

    // focus arrives before any transition evidence — the gate stays.
    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    coordinator.routeFocused('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    // Only transition-family events (or the long silence) resolve it.
    coordinator.transitionStarted('home-post');
    coordinator.transitionFinished('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
    expect(timers.pendingCount).toBe(0);
  });

  it('a blur event does not release settling', () => {
    const { coordinator, timers } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.routeFocused('home-post');

    coordinator.setNavigationState(appTree({ homeIndex: 0 }));
    // Neither blur nor focus is release evidence — blur may fire while the
    // leaving screen still animates, focus may arrive before transitionStart.
    coordinator.routeBlurred('home-post');
    coordinator.routeFocused('home-feed');
    expect(coordinator.isEligible('route:home-feed')).toBe(false);
    timers.advance(300); // silence → never-animated → classify + release
    expect(coordinator.isEligible('route:home-feed')).toBe(true);
  });

  // Desired behavior (navigator-ownership-mapping milestone): a registered
  // adapter on ONE navigator should not gate unrelated navNodes. The current
  // NavigatorRegistration contract carries no navNode ownership, so
  // registration is intentionally global — conservative (never early-release)
  // but it can delay e.g. a tab switch under MainTabs by up to the silence
  // window when only RootStack has an adapter. Implement only if real-device
  // traces show the extra latency is harmful.
  it.todo('does not delay unrelated non-animated tabs');
});

describe('diagnostic bookkeeping bounds', () => {
  it('bounds focusHints — oldest hints are evicted past the cap', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    // 300 focus events on keys never present in the state — the hints map
    // is diagnostics-only and must not grow with route-key churn.
    for (let i = 0; i < 300; i += 1) coordinator.routeFocused(`ephemeral-${i}`);

    coordinator.isEligible('route:ephemeral-0'); // oldest — evicted
    coordinator.isEligible('route:ephemeral-299'); // newest — retained
    const warned = sink.byCode('untracked-route');
    expect(warned).toHaveLength(2);
    expect(warned[0]?.details?.focusHint).toBeUndefined();
    expect(warned[1]?.details?.focusHint).toBe('focus');
  });

  it('bounds warnedUntrackedRoutes — FIFO keeps warn-once for recent keys', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree());
    for (let i = 0; i < 300; i += 1) coordinator.isEligible(`route:never-${i}`);
    expect(sink.byCode('untracked-route')).toHaveLength(300); // all warned once

    // A still-retained key stays silent; an evicted one may warn once more.
    coordinator.isEligible('route:never-299');
    expect(sink.byCode('untracked-route')).toHaveLength(300);
    coordinator.isEligible('route:never-0');
    expect(sink.byCode('untracked-route')).toHaveLength(301);
  });
});

describe('overlapping transitions (documented single-barrier semantics)', () => {
  it('the first transitionFinished releases the navNode barrier', () => {
    const { coordinator, sink } = setup();
    coordinator.setNavigationState(appTree({ homeIndex: 1 }));
    coordinator.transitionStarted('home-post');
    // A second transition starts while the barrier is open — ignored by
    // design, and surfaced via the barrier-already-open diagnostic.
    coordinator.transitionStarted('home-feed');
    expect(sink.byCode('barrier-already-open')).toHaveLength(1);
    // Current contract: a navNode has at most one barrier; the first
    // transitionFinished closes it even if another transition might still
    // be running. Revisit with device evidence before counting.
    coordinator.transitionFinished('home-post');
    expect(coordinator.getRouteStatus('home-post').hasPendingTransition).toBe(false);
  });
});

describe('routeScopeId', () => {
  it('builds route:<key> scope ids', () => {
    const { coordinator } = setup();
    expect(coordinator.routeScopeId('abc')).toBe('route:abc');
  });
});
