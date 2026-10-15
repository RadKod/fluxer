%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(health_handler).
-typing([eqwalizer]).

-export([init/2]).

-type mode() :: liveness | readiness | drain | undrain.

-spec init(cowboy_req:req(), term()) -> {ok, cowboy_req:req(), term()}.
init(Req0, Mode0) ->
    Mode = normalize_mode(Mode0),
    {StatusCode, Body} = response_for_mode(Mode, Req0),
    Req = cowboy_req:reply(
        StatusCode,
        gateway_build_info:version_headers(#{<<"content-type">> => <<"text/plain">>}),
        Body,
        Req0
    ),
    {ok, Req, Mode}.

-spec normalize_mode(term()) -> mode().
normalize_mode(drain) -> drain;
normalize_mode(undrain) -> undrain;
normalize_mode(readiness) -> readiness;
normalize_mode(_) -> liveness.

-spec response_for_mode(mode(), cowboy_req:req()) -> {200 | 403 | 409 | 503, binary()}.
response_for_mode(liveness, _Req) ->
    {200, <<"OK">>};
response_for_mode(readiness, Req) ->
    readiness_response(Req);
response_for_mode(drain, Req) ->
    drain_response(Req);
response_for_mode(undrain, Req) ->
    undrain_response(Req).

-spec readiness_response(cowboy_req:req()) -> {200 | 403 | 503, binary()}.
readiness_response(Req) ->
    case is_loopback_request(Req) orelse is_readiness_network_request(Req) of
        false ->
            {403, <<"FORBIDDEN">>};
        true ->
            readiness_status(
                gateway_node_router:is_ready() andalso cluster_rpc_ready()
            )
    end.

-spec cluster_rpc_ready() -> boolean().
cluster_rpc_ready() ->
    case fluxer_gateway_env:get(cluster_enabled) of
        true ->
            gateway_cluster_membership:rpc_ready() andalso
                role_subscriptions_ready(fluxer_gateway_sup:current_role()) andalso
                gateway_cluster_membership:rpc_ready();
        _ ->
            true
    end.

-spec role_subscriptions_ready(atom()) -> boolean().
role_subscriptions_ready(Role) ->
    case gateway_nats_rpc:rpc_subjects_for_role(Role) of
        [] -> true;
        _ -> gateway_nats_rpc:rpc_ready() andalso gateway_nats_pool:rpc_ready()
    end.

-spec readiness_status(boolean()) -> {200 | 503, binary()}.
readiness_status(true) ->
    {200, <<"OK">>};
readiness_status(false) ->
    {503, <<"DRAINING">>}.

-spec drain_response(cowboy_req:req()) -> {200 | 403, binary()}.
drain_response(Req) ->
    case is_loopback_request(Req) of
        false ->
            {403, <<"FORBIDDEN">>};
        true ->
            ok = activate_drain(),
            {200, <<"DRAINING">>}
    end.

-spec undrain_response(cowboy_req:req()) -> {200 | 403 | 409, binary()}.
undrain_response(Req) ->
    case is_loopback_request(Req) of
        false ->
            {403, <<"FORBIDDEN">>};
        true ->
            undrain_status(deactivate_drain())
    end.

-spec undrain_status(term()) -> {200 | 409, binary()}.
undrain_status(ok) ->
    {200, <<"READY">>};
undrain_status({error, handoff_in_flight}) ->
    {409, <<"HANDOFF_IN_FLIGHT">>};
undrain_status(_Error) ->
    {409, <<"UNAVAILABLE">>}.

-spec activate_drain() -> ok.
activate_drain() ->
    gateway_cluster_handoff:drain_async().

-spec deactivate_drain() -> ok | {error, term()}.
deactivate_drain() ->
    gateway_cluster_handoff:undrain().

%% An edge probing readiness over the private network (FLUXER_GATEWAY_READINESS_ALLOWED_CIDRS).
%% Judged by the socket peer, never a forwarded header. Drain and undrain stay loopback only.
-spec is_readiness_network_request(cowboy_req:req()) -> boolean().
is_readiness_network_request(Req) ->
    case fluxer_gateway_env:get(readiness_allowed_networks) of
        [_ | _] = Networks ->
            {Ip, _Port} = cowboy_req:peer(Req),
            gateway_metrics_access:is_peer_allowed(Ip, Networks);
        _ ->
            false
    end.

-spec is_loopback_request(cowboy_req:req()) -> boolean().
is_loopback_request(Req) ->
    case cowboy_req:peer(Req) of
        {{127, 0, 0, 1}, _Port} ->
            true;
        {{0, 0, 0, 0, 0, 0, 0, 1}, _Port} ->
            true;
        _ ->
            false
    end.

-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

normalize_mode_test() ->
    ?assertEqual(liveness, normalize_mode(undefined)),
    ?assertEqual(liveness, normalize_mode([])),
    ?assertEqual(readiness, normalize_mode(readiness)),
    ?assertEqual(drain, normalize_mode(drain)),
    ?assertEqual(undrain, normalize_mode(undrain)).

cluster_rpc_gate_readiness_test() ->
    Key = {fluxer_gateway, runtime_config},
    Previous = persistent_term:get(Key, undefined),
    persistent_term:put(Key, #{cluster_enabled => true}),
    try
        ?assertEqual({503, <<"DRAINING">>}, readiness_response(#{peer => {{127, 0, 0, 1}, 1}})),
        ?assertEqual({403, <<"FORBIDDEN">>}, readiness_response(#{peer => {{10, 0, 0, 1}, 1}}))
    after
        case Previous of
            undefined -> persistent_term:erase(Key);
            _ -> persistent_term:put(Key, Previous)
        end
    end.

readiness_allowed_networks_reach_readiness_only_test() ->
    Networks = [{{10, 0, 0, 0}, 24}],
    with_runtime_config(
        #{cluster_enabled => true, readiness_allowed_networks => Networks}, fun() ->
            persistent_term:erase({fluxer_gateway, draining}),
            Allowed = #{peer => {{10, 0, 0, 7}, 1}},
            ?assertEqual({503, <<"DRAINING">>}, readiness_response(Allowed)),
            ?assertEqual(
                {403, <<"FORBIDDEN">>}, readiness_response(#{peer => {{10, 0, 1, 7}, 1}})
            ),
            ?assertEqual({403, <<"FORBIDDEN">>}, drain_response(Allowed)),
            ?assertNot(gateway_node_router:is_draining()),
            ?assertEqual({403, <<"FORBIDDEN">>}, undrain_response(Allowed))
        end
    ).

readiness_without_allowed_networks_answers_loopback_only_test() ->
    with_runtime_config(#{cluster_enabled => false}, fun() ->
        persistent_term:erase({fluxer_gateway, draining}),
        ?assertEqual({200, <<"OK">>}, readiness_response(#{peer => {{127, 0, 0, 1}, 1}})),
        ?assertEqual(
            {403, <<"FORBIDDEN">>}, readiness_response(#{peer => {{127, 0, 0, 2}, 1}})
        ),
        ?assertEqual({403, <<"FORBIDDEN">>}, readiness_response(#{peer => {{10, 0, 0, 7}, 1}}))
    end).

with_runtime_config(Config, Fun) ->
    Key = {fluxer_gateway, runtime_config},
    Previous = persistent_term:get(Key, undefined),
    persistent_term:put(Key, Config),
    try
        Fun()
    after
        case Previous of
            undefined -> persistent_term:erase(Key);
            _ -> persistent_term:put(Key, Previous)
        end
    end.

readiness_status_test() ->
    ?assertEqual({200, <<"OK">>}, readiness_status(true)),
    ?assertEqual({503, <<"DRAINING">>}, readiness_status(false)).

undrain_status_test() ->
    ?assertEqual({200, <<"READY">>}, undrain_status(ok)),
    ?assertEqual({409, <<"HANDOFF_IN_FLIGHT">>}, undrain_status({error, handoff_in_flight})),
    ?assertEqual({409, <<"UNAVAILABLE">>}, undrain_status({error, unavailable})).

activate_drain_sets_draining_flag_test() ->
    persistent_term:erase({fluxer_gateway, draining}),
    ?assertEqual(ok, activate_drain()),
    ?assert(gateway_node_router:is_draining()),
    persistent_term:erase({fluxer_gateway, draining}).

deactivate_drain_clears_draining_flag_test() ->
    persistent_term:erase({fluxer_gateway, draining}),
    ?assertEqual(ok, activate_drain()),
    ?assert(gateway_node_router:is_draining()),
    ?assertEqual(ok, deactivate_drain()),
    ?assertNot(gateway_node_router:is_draining()),
    ?assertEqual({200, <<"OK">>}, readiness_status(gateway_node_router:is_ready())),
    persistent_term:erase({fluxer_gateway, draining}).

-endif.
