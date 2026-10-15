%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(gateway_nats_pool_reconnect_tests).
-typing([eqwalizer]).
-include_lib("eunit/include/eunit.hrl").
-export([log/2]).

pool_reconnect_test_() ->
    [
        {Name, {timeout, 30, fun() -> run_isolated(Test) end}}
     || {Name, Test} <- [
            {"accepted but unready cycles retain failures", fun unready_cycles/0},
            {"ready then immediate loss keeps backing off", fun ready_loss_cycles/0},
            {"stable ready resets failures", fun current_ready/0},
            {"ready schedules the stability check", fun stability_timer/0},
            {"stale ready retains failures", fun stale_ready/0},
            {"stale stability check retains failures", fun stale_stable/0},
            {"RPC disabled ready resets failures", fun disabled_ready/0},
            {"early ready is replayed for both cluster settings", fun early_ready_replay/0},
            {"capped exponential jitter bounds", fun jitter_bounds/0},
            {"all slots recover soon after a long outage", fun outage_recovery/0},
            {"failure logs are limited and recovery starts a new period", fun log_period/0},
            {"connect error timeout and invalid URL share the log limit", fun error_paths/0},
            {"all roles retain NATS and control consumers", fun role_children/0},
            {"termination erases slot failure keys", fun terminate_keys/0}
        ]
    ].

run_isolated(Test) ->
    with_fixture(fun() -> run_worker(Test) end).

run_worker(Test) ->
    {Pid, Ref} = spawn_monitor(fun() ->
        receive
            run -> Test()
        after 20000 -> ok
        end
    end),
    try
        ok = logger:update_handler_config(?MODULE, config, #{owner => Pid}),
        Pid ! run,
        receive
            {'DOWN', Ref, process, Pid, normal} -> ok;
            {'DOWN', Ref, process, Pid, Reason} -> error(Reason)
        after 20000 ->
            error(test_timeout)
        end
    after
        exit(Pid, kill),
        erlang:demonitor(Ref, [flush])
    end.

with_fixture(Test) ->
    Keys = [
        {fluxer_gateway, runtime_config},
        {gateway_nats_pool, connections},
        {gateway_nats_pool, reply_publish_failures},
        failure_key(0),
        failure_key(1)
    ],
    Saved = [{Key, persistent_term:get(Key, undefined)} || Key <- Keys],
    #{level := LogLevel} = logger:get_primary_config(),
    meck:new(nats, [no_link]),
    try
        persistent_term:put({fluxer_gateway, runtime_config}, #{
            cluster_enabled => false, gateway_role => websocket, nats_rpc_enabled => true
        }),
        persistent_term:erase(failure_key(0)),
        persistent_term:erase(failure_key(1)),
        meck:expect(nats, monitor, fun(_) -> make_ref() end),
        meck:expect(nats, disconnect, fun(_) -> ok end),
        meck:expect(nats, sub, fun(_, _, _) -> {ok, {'$sid', 1}} end),
        ok = logger:set_primary_config(level, all),
        ok = logger:add_handler(?MODULE, ?MODULE, #{
            level => all, config => #{owner => self()}
        }),
        Test()
    after
        logger:remove_handler(?MODULE),
        logger:set_primary_config(level, LogLevel),
        meck:unload(nats),
        lists:foreach(fun restore/1, Saved)
    end.

restore({Key, undefined}) -> persistent_term:erase(Key);
restore({Key, Value}) -> persistent_term:put(Key, Value).

log(#{meta := #{slot := _}} = Event, #{config := #{owner := Owner}}) ->
    Owner ! {pool_log, Event},
    ok;
log(_, _) ->
    ok.

unready_cycles() ->
    _ = lists:foldl(
        fun(N, State) ->
            Accepted = accept(State),
            [Ref] = maps:keys(maps:get(monitors, Accepted)),
            ?assertEqual(N - 1, failures(0)),
            ?assertEqual([], logs()),
            Closed = handle({self(), closed}, Accepted),
            ?assertEqual(N, failures(0)),
            _ = logs(),
            ?assertEqual(Closed, handle({'DOWN', Ref, process, self(), normal}, Closed)),
            ?assertEqual(Closed, handle({self(), closed}, Closed)),
            ?assertEqual(N, failures(0)),
            ?assertEqual([], logs()),
            Closed
        end,
        state(),
        lists:seq(1, 8)
    ).

ready_loss_cycles() ->
    _ = lists:foldl(
        fun(N, State) ->
            Ready = handle({self(), ready}, accept(State)),
            ?assertEqual(N - 1, failures(0)),
            Closed = handle({self(), {error, authorization_violation}}, Ready),
            ?assertEqual(N, failures(0)),
            ?assertEqual(Closed, handle({slot_stable, 0, self()}, Closed)),
            ?assertEqual(N, failures(0)),
            Closed
        end,
        state(),
        lists:seq(1, 8)
    ),
    _ = logs().

current_ready() ->
    persistent_term:put(failure_key(0), 5),
    Accepted = accept(state()),
    ?assertEqual(5, failures(0)),
    Ready = handle({self(), ready}, Accepted),
    ?assertEqual(5, failures(0)),
    ?assertEqual([], logs()),
    ?assertEqual(Ready, handle({self(), ready}, Ready)),
    _ = handle({slot_stable, 0, self()}, Ready),
    ?assertEqual(0, failures(0)),
    ?assertEqual(1, length(logs())).

stability_timer() ->
    _ = handle({self(), ready}, accept(state())),
    Self = self(),
    receive
        {slot_stable, 0, Self} -> error(stability_check_too_early)
    after 9500 -> ok
    end,
    receive
        {slot_stable, 0, Self} -> ok
    after 1500 -> error(stability_check_missing)
    end.

stale_ready() ->
    persistent_term:put(failure_key(0), 5),
    Current = idle_process(),
    try
        State = (state())#{slots => #{0 => Current}},
        ?assertEqual(State, handle({self(), ready}, State)),
        ?assertEqual(5, failures(0)),
        ?assertEqual([], logs())
    after
        exit(Current, kill)
    end.

stale_stable() ->
    persistent_term:put(failure_key(0), 5),
    Ready = handle({self(), ready}, accept(state())),
    Current = idle_process(),
    try
        Replaced = Ready#{slots => #{0 => Current}},
        ?assertEqual(Replaced, handle({slot_stable, 0, self()}, Replaced)),
        Lost = handle({self(), closed}, Ready),
        _ = logs(),
        ?assertEqual(Lost, handle({slot_stable, 0, self()}, Lost)),
        ?assertEqual(6, failures(0)),
        ?assertEqual([], logs())
    after
        exit(Current, kill)
    end.

disabled_ready() ->
    persistent_term:put(failure_key(0), 3),
    Accepted = accept((state())#{rpc_enabled => false}),
    Ready = handle({self(), ready}, Accepted),
    ?assertEqual(3, failures(0)),
    _ = handle({slot_stable, 0, self()}, Ready),
    ?assertEqual(0, failures(0)),
    ?assertEqual(#{}, maps:get(subs, Ready)),
    ?assertNot(meck:called(nats, sub, '_')).

early_ready_replay() ->
    lists:foreach(fun assert_early_ready_replay/1, [false, true]).

assert_early_ready_replay(ClusterEnabled) ->
    persistent_term:put({fluxer_gateway, runtime_config}, #{
        cluster_enabled => ClusterEnabled,
        gateway_role => websocket,
        nats_core_url => <<"nats://127.0.0.1:4222">>
    }),
    persistent_term:put(failure_key(0), 5),
    Conn = idle_process(),
    try
        meck:expect(nats, connect, fun(_, _) -> {ok, Conn} end),
        meck:expect(nats, controlling_process, fun(_, Parent) ->
            Parent ! {Conn, ready},
            ok
        end),
        meck:expect(nats, is_ready, fun(_) -> true end),
        Connecting = gateway_nats_pool_conn:connect_slot(0, state()),
        receive
            {Conn, ready} ->
                ?assertEqual(Connecting, handle({Conn, ready}, Connecting))
        after 1000 -> error(early_ready_timeout)
        end,
        Accepted =
            receive
                {nats_pool_connect_result, 0, _, {ok, Conn}} = Result ->
                    handle(Result, Connecting)
            after 1000 -> error(connect_result_timeout)
            end,
        ?assertEqual(5, failures(0)),
        ?assertEqual([], logs()),
        Ready =
            receive
                {Conn, ready} -> handle({Conn, ready}, Accepted)
            after 1000 -> error(ready_replay_timeout)
            end,
        ?assertEqual(Ready, handle({Conn, ready}, Ready)),
        _ = handle({slot_stable, 0, Conn}, Ready),
        ?assertEqual(0, failures(0)),
        ?assertEqual(1, length(logs()))
    after
        exit(Conn, kill)
    end.

jitter_bounds() ->
    rand:seed(exsplus, {17, 23, 41}),
    lists:foreach(
        fun({Failures, Base}) ->
            Delays = [
                gateway_nats_pool_conn:reconnect_delay(Failures)
             || _ <- lists:seq(1, 100)
            ],
            ?assert(lists:all(fun(D) -> D >= Base div 2 andalso D =< Base end, Delays)),
            ?assertMatch([_, _ | _], lists:usort(Delays))
        end,
        [
            {0, 2000},
            {1, 2000},
            {2, 4000},
            {3, 8000},
            {4, 15000},
            {5, 15000},
            {7, 15000},
            {1000000, 15000}
        ]
    ).

outage_recovery() ->
    OutageMs = 60000,
    lists:foreach(
        fun(Seed) ->
            rand:seed(exsplus, {Seed, Seed * 7 + 1, Seed * 13 + 2}),
            Recovered = [recovery_time(0, 0, OutageMs) || _Slot <- lists:seq(1, 16)],
            ?assert(lists:max(Recovered) - OutageMs =< 17000)
        end,
        lists:seq(1, 50)
    ).

recovery_time(Now, _Failures, OutageMs) when Now >= OutageMs ->
    Now;
recovery_time(Now, Failures, OutageMs) ->
    Delay = gateway_nats_pool_conn:reconnect_delay(Failures + 1),
    ?assert(Failures > 1 orelse Delay =< 4000),
    recovery_time(Now + Delay, Failures + 1, OutageMs).

log_period() ->
    First = handle({self(), closed}, accept(state())),
    ?assertEqual(1, length(logs())),
    Repeated = handle({self(), closed}, accept(First)),
    ?assertEqual([], logs()),
    Expired = Repeated#{
        failure_log_times => #{0 => erlang:monotonic_time(millisecond) - 60001}
    },
    Next = handle({self(), closed}, accept(Expired)),
    ?assertEqual(1, length(logs())),
    Ready = handle({slot_stable, 0, self()}, handle({self(), ready}, accept(Next))),
    _ = logs(),
    ?assertEqual(#{}, maps:get(failure_log_times, Ready)),
    _ = handle({self(), closed}, Ready),
    ?assertEqual(1, length(logs())).

error_paths() ->
    Error = handle(
        {nats_pool_connect_result, 0, self(), {error, authorization_failed}}, pending(state())
    ),
    ?assertEqual(1, length(logs())),
    Worker = idle_process(),
    Token = make_ref(),
    Timer = erlang:send_after(60000, self(), {connect_timeout, 0, Token}),
    try
        Timeout = handle({connect_timeout, 0, Token}, Error#{
            connecting => #{0 => #{pid => Worker, token => Token, timer => Timer}}
        }),
        ?assertEqual([], logs()),
        Invalid = gateway_nats_pool_conn:connect_slot(0, Timeout),
        ?assertEqual([], logs()),
        ?assertEqual(3, failures(0)),
        ?assertEqual(1, map_size(maps:get(failure_log_times, Invalid))),
        Other = gateway_nats_pool_conn:connect_slot(1, Invalid),
        ?assertEqual(1, length(logs())),
        ?assertEqual(2, map_size(maps:get(failure_log_times, Other)))
    after
        erlang:cancel_timer(Timer),
        exit(Worker, kill)
    end.

role_children() ->
    lists:foreach(
        fun(ClusterConfig) ->
            lists:foreach(
                fun(Role) -> assert_role_children(Role, ClusterConfig) end,
                [all, websocket, sessions, presence, guilds, calls, push]
            )
        end,
        [#{}, #{cluster_enabled => false}, #{cluster_enabled => true}]
    ).

assert_role_children(Role, ClusterConfig) ->
    persistent_term:put({fluxer_gateway, runtime_config}, ClusterConfig#{gateway_role => Role}),
    {ok, {_, Children}} = fluxer_gateway_sup:init([]),
    lists:foreach(
        fun(Module) ->
            ?assert(
                lists:any(
                    fun(#{id := Id, start := Start}) ->
                        Id =:= Module andalso Start =:= {Module, start_link, []}
                    end,
                    Children
                )
            )
        end,
        [gateway_nats_pool, gateway_nats_rpc, gateway_rollout_config, channel_threads_config]
    ).

terminate_keys() ->
    persistent_term:put(failure_key(0), 5),
    persistent_term:put(failure_key(1), 7),
    ok = gateway_nats_pool:terminate(normal, (state())#{pool_size => 2}),
    ?assertEqual(undefined, persistent_term:get(failure_key(0), undefined)),
    ?assertEqual(undefined, persistent_term:get(failure_key(1), undefined)).

state() ->
    #{
        slots => #{},
        monitors => #{},
        connecting => #{},
        subs => #{},
        pool_size => 1,
        rpc_enabled => true,
        handler_count => 0,
        handler_refs => #{},
        max_handlers => 10
    }.

idle_process() ->
    spawn(fun() ->
        receive
            stop -> ok
        after 60000 -> ok
        end
    end).

pending(State) ->
    State#{connecting => #{0 => #{pid => self(), token => make_ref(), timer => undefined}}}.

accept(State) ->
    handle({nats_pool_connect_result, 0, self(), {ok, self()}}, pending(State)).

handle(Message, State) ->
    {noreply, Next} = gateway_nats_pool:handle_info(Message, State),
    Next.

failure_key(Idx) -> {{gateway_nats_pool, failure_counts}, Idx}.

failures(Idx) -> persistent_term:get(failure_key(Idx), 0).

logs() ->
    receive
        {pool_log, Event} -> [Event | logs()]
    after 0 -> []
    end.
