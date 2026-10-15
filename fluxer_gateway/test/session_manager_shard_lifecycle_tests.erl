%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(session_manager_shard_lifecycle_tests).
-typing([eqwalizer]).

-include_lib("eunit/include/eunit.hrl").

build_test_state(Overrides) ->
    Base = #{
        sessions => #{},
        identify_attempts => [],
        pending_identifies => #{},
        identify_workers => #{},
        shard_index => 0
    },
    maps:merge(Base, Overrides).

build_pending_identify(Overrides) ->
    Base = #{
        request => #{},
        socket_pid => self(),
        froms => [],
        worker_ref => make_ref(),
        worker_token => make_ref(),
        timeout_ref => make_ref()
    },
    maps:merge(Base, Overrides).

spawn_test_proc() -> spawn(fun test_proc_loop/0).
test_proc_loop() ->
    receive
        _ -> ok
    after 30000 -> ok
    end.

-spec test_from() -> gen_server:from().
test_from() ->
    {self(), make_ref()}.

handle_start_call_rejects_during_drain_test() ->
    State = build_test_state(#{}),
    ?assertEqual(
        {reply, {error, draining}, State},
        session_manager_shard_lifecycle:handle_start_call(true, #{}, self(), test_from(), State)
    ).

handle_start_call_refuses_new_session_over_node_session_limit_test() ->
    with_node_session_limit_one(1, fun() ->
        State = build_test_state(#{}),
        Request = #{session_id => <<"over-limit-session">>, peer_ip => <<"198.51.100.1">>},
        ?assertEqual(
            {reply, {error, session_at_capacity}, State},
            session_manager_shard_lifecycle:handle_start_call(
                false, Request, self(), test_from(), State
            )
        )
    end).

handle_start_call_keeps_existing_session_over_node_session_limit_test() ->
    with_node_session_limit_one(1, fun() ->
        SessionId = <<"existing-session">>,
        Pid = spawn_test_proc(),
        State = build_test_state(#{sessions => #{SessionId => {Pid, make_ref()}}}),
        ?assertEqual(
            {reply, {success, Pid}, State},
            session_manager_shard_lifecycle:handle_start_call(
                false, #{session_id => SessionId}, self(), test_from(), State
            )
        )
    end).

%% An Identify admitted before its fetch is refused when it completes if the node filled meanwhile.
identify_completion_refused_when_node_filled_during_fetch_test() ->
    with_node_session_limit_one(0, fun() ->
        ?assertEqual(ok, gateway_ip_connections:admit_session()),
        ok = gateway_connection_metrics:note_shard_sessions(0, 1),
        SessionId = <<"filled-during-fetch-session">>,
        ReplyRef = make_ref(),
        WorkerRef = make_ref(),
        Pending = build_pending_identify(#{
            request => #{identify_data => #{}, version => 1},
            froms => [{self(), ReplyRef}],
            worker_ref => WorkerRef
        }),
        State0 = build_test_state(#{
            pending_identifies => #{SessionId => Pending},
            identify_workers => #{WorkerRef => {SessionId, self()}}
        }),
        Data = #{<<"user">> => #{<<"id">> => <<"4242">>, <<"username">> => <<"u">>}},
        {noreply, State1} = session_manager_shard_lifecycle:complete_identify_fetch(
            SessionId, maps:get(worker_token, Pending), {ok, Data}, State0
        ),
        ?assertEqual(#{}, maps:get(sessions, State1)),
        assert_receive({ReplyRef, {error, session_at_capacity}})
    end).

%% FLUXER_GATEWAY_MAX_SESSIONS = 1 with Count sessions already on this node.
with_node_session_limit_one(Count, Fun) ->
    OldRateLimits = os:getenv("FLUXER_DISABLE_RATE_LIMITS"),
    os:unsetenv("FLUXER_DISABLE_RATE_LIMITS"),
    Previous = fluxer_gateway_env:get(max_sessions),
    _ = fluxer_gateway_env:patch(#{max_sessions => 1}),
    ok = process_registry:init(),
    gateway_connection_metrics:reset_for_tests(),
    ok = gateway_connection_metrics:init_sessions(1),
    ok = gateway_connection_metrics:note_shard_sessions(0, Count),
    try
        Fun()
    after
        gateway_connection_metrics:reset_for_tests(),
        _ = fluxer_gateway_env:patch(#{max_sessions => Previous}),
        case OldRateLimits of
            false -> os:unsetenv("FLUXER_DISABLE_RATE_LIMITS");
            Value -> os:putenv("FLUXER_DISABLE_RATE_LIMITS", Value)
        end
    end.

identify_fetch_timeout_replies_and_cleans_worker_test() ->
    SessionId = <<"identify-timeout-session">>,
    WorkerPid = spawn_test_proc(),
    WorkerRef = monitor(process, WorkerPid),
    ReplyRef = make_ref(),
    TimeoutRef = erlang:send_after(5000, self(), stale_timeout),
    Pending = build_pending_identify(#{
        froms => [{self(), ReplyRef}], worker_ref => WorkerRef, timeout_ref => TimeoutRef
    }),
    State0 = build_test_state(#{
        pending_identifies => #{SessionId => Pending},
        identify_workers => #{WorkerRef => {SessionId, WorkerPid}}
    }),
    {noreply, State1} = session_manager_shard_lifecycle:handle_identify_fetch_timeout(
        SessionId, WorkerRef, State0
    ),
    ?assertEqual(#{}, maps:get(pending_identifies, State1)),
    ?assertEqual(#{}, maps:get(identify_workers, State1)),
    assert_receive({ReplyRef, {error, timeout}}),
    assert_no_receive(stale_timeout).

complete_identify_fetch_cleans_pending_on_error_test() ->
    SessionId = <<"complete-error-session">>,
    ReplyRef = make_ref(),
    WorkerRef = make_ref(),
    Pending = build_pending_identify(#{
        froms => [{self(), ReplyRef}], worker_ref => WorkerRef
    }),
    Token = maps:get(worker_token, Pending),
    State0 = build_test_state(#{
        pending_identifies => #{SessionId => Pending},
        identify_workers => #{WorkerRef => {SessionId, self()}}
    }),
    {noreply, State1} = session_manager_shard_lifecycle:complete_identify_fetch(
        SessionId, Token, {error, some_rpc_error}, State0
    ),
    ?assertEqual(#{}, maps:get(pending_identifies, State1)),
    ?assertEqual(#{}, maps:get(identify_workers, State1)),
    assert_receive({ReplyRef, {error, some_rpc_error}}).

complete_identify_fetch_accepts_wrapped_timing_result_test() ->
    SessionId = <<"complete-error-with-timings-session">>,
    ReplyRef = make_ref(),
    WorkerRef = make_ref(),
    Pending = build_pending_identify(#{
        request => #{gw_timings => gateway_timings:new()},
        froms => [{self(), ReplyRef}],
        worker_ref => WorkerRef
    }),
    Token = maps:get(worker_token, Pending),
    State0 = build_test_state(#{
        pending_identifies => #{SessionId => Pending},
        identify_workers => #{WorkerRef => {SessionId, self()}}
    }),
    WrappedResult = {{error, some_rpc_error}, gateway_timings:new()},
    {noreply, State1} = session_manager_shard_lifecycle:complete_identify_fetch(
        SessionId, Token, WrappedResult, State0
    ),
    ?assertEqual(#{}, maps:get(pending_identifies, State1)),
    ?assertEqual(#{}, maps:get(identify_workers, State1)),
    assert_receive({ReplyRef, {error, some_rpc_error}}).

stale_identify_fetch_result_ignores_wrong_token_test() ->
    SessionId = <<"stale-identify-result-session">>,
    ReplyRef = make_ref(),
    WorkerRef = make_ref(),
    Pending = build_pending_identify(#{
        froms => [{self(), ReplyRef}], worker_ref => WorkerRef, worker_token => make_ref()
    }),
    State0 = build_test_state(#{
        pending_identifies => #{SessionId => Pending},
        identify_workers => #{WorkerRef => {SessionId, self()}}
    }),
    {noreply, State1} = session_manager_shard_lifecycle:complete_identify_fetch(
        SessionId, make_ref(), {error, invalid_token}, State0
    ),
    ?assertEqual(State0, State1),
    assert_no_receive({ReplyRef, '_'}).

malformed_identify_payload_returns_error_test() ->
    State0 = build_test_state(#{}),
    Expected = {reply, {error, {invalid_identify_payload, missing_user}}, State0},
    ?assertEqual(
        Expected,
        session_manager_shard_lifecycle:build_and_start_session(
            #{}, #{}, 1, self(), <<"bad">>, #{}, State0
        )
    ).

assert_receive(Pattern) ->
    receive
        Pattern -> ok
    after 200 -> ?assert(false)
    end.

assert_no_receive(Pattern) ->
    receive
        Pattern -> ?assert(false)
    after 100 -> ok
    end.
