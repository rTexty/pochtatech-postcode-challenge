"""Deterministic, dependency-free policy for the fictional pricing bench."""

_RATE_DENOMINATOR = 10_000
_RATE_HALF = 5_000
_MISSING = object()


def _as_int(value, default=0):
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return default


def _as_bool(value):
    return value is True


def _answers(obs):
    answers = obs.get("answers", {}) if isinstance(obs, dict) else {}
    return answers if isinstance(answers, dict) else {}


def _value(obs, field):
    answers = _answers(obs)
    if field in answers:
        return answers[field]
    if isinstance(obs, dict):
        return obs.get(field, _MISSING)
    return _MISSING


def _first_missing(obs, fields):
    answered = _answers(obs)
    for field in fields:
        value = _value(obs, field)
        if (value is _MISSING or value is None) and field not in answered:
            return field
    return None


def _complete(obs, fields):
    return all(
        _value(obs, field) is not _MISSING and _value(obs, field) is not None
        for field in fields
    )


def _round_half_up_rate(product):
    if product >= 0:
        return (product + _RATE_HALF) // _RATE_DENOMINATOR
    return -((-product + _RATE_HALF) // _RATE_DENOMINATOR)


def _postage_benefit(months, rate_bp, cap):
    if not isinstance(months, list):
        months = []
    total = 0
    for month in months:
        rounded = _round_half_up_rate(_as_int(month) * rate_bp)
        total += min(rounded, cap)
    return total


def _corridor(ceiling, floor):
    lower = max(1, floor + 1)
    upper = ceiling - 1
    return lower, upper, upper < lower


def _fee_in_corridor(fee, ceiling, floor):
    lower, upper, empty = _corridor(ceiling, floor)
    return not empty and lower <= fee <= upper


def _household_zero():
    return {
        "ceiling": 0,
        "floor": 0,
        "buyer_net": 0,
        "operator_net": 0,
        "offer": False,
    }


_HOUSEHOLD_REQUIRED = (
    "months",
    "rate_bp",
    "cap",
    "pack",
    "ordinary_benefit",
    "fee",
    "cost",
    "new_margin",
)


def _household_values(obs):
    months = _value(obs, "months")
    if not isinstance(months, list):
        months = []
    rate_bp = _as_int(_value(obs, "rate_bp"))
    cap = _as_int(_value(obs, "cap"))
    pack = _as_int(_value(obs, "pack"))
    ordinary = _as_int(_value(obs, "ordinary_benefit"))
    extra = _as_int(_value(obs, "extra_value"), 0)
    fee = _as_int(_value(obs, "fee"))
    cost = _as_int(_value(obs, "cost"))
    new_margin = _as_int(_value(obs, "new_margin"))
    postage = _postage_benefit(months, rate_bp, cap)
    ceiling = postage + pack + extra - ordinary
    floor = cost - new_margin
    return postage, ceiling, floor, fee


def _household_paid(obs):
    complete = _complete(obs, _HOUSEHOLD_REQUIRED)
    _, ceiling, floor, fee = _household_values(obs)
    buyer_net = ceiling - fee
    operator_net = fee - floor
    offer = complete and _fee_in_corridor(fee, ceiling, floor)
    return {
        "ceiling": ceiling,
        "floor": floor,
        "buyer_net": buyer_net,
        "operator_net": operator_net,
        "offer": offer,
    }


def _cap_surfaces(months, rate_bp, floor, pack, extra_value, ordinary_benefit):
    surfaces = []
    for cap in (0, 5000, 10000):
        postage = _postage_benefit(months, rate_bp, cap)
        ceiling = postage + pack + extra_value - ordinary_benefit
        lower, upper, empty = _corridor(ceiling, floor)
        surfaces.append(
            {
                "cap": cap,
                "ceiling": ceiling,
                "floor": floor,
                "min_fee": lower,
                "max_fee": upper,
                "corridor_empty": empty,
            }
        )
    return surfaces


def _household_diagnostics(obs):
    result = _household_paid(obs)
    postage, ceiling, floor, fee = _household_values(obs)
    months = _value(obs, "months")
    if not isinstance(months, list):
        months = []
    rate_bp = _as_int(_value(obs, "rate_bp"))
    pack = _as_int(_value(obs, "pack"))
    ordinary = _as_int(_value(obs, "ordinary_benefit"))
    extra = _as_int(_value(obs, "extra_value"), 0)
    lower, upper, empty = _corridor(ceiling, floor)
    downside_ceiling = postage + pack - ordinary
    _, _, downside_empty = _corridor(downside_ceiling, floor)
    result.update(
        {
            "postage_benefit": postage,
            "outside_option": ordinary,
            "corridor_lower": lower,
            "corridor_upper": upper,
            "corridor_empty": empty,
            "required_incremental_value": fee + 1,
            "incremental_value_shortfall": max(0, fee + 1 - ceiling),
            "outside_option_gain_to_erase_buyer_surplus": max(0, ceiling - fee),
            "cap_surfaces": _cap_surfaces(months, rate_bp, floor, pack, extra, ordinary),
            "stressed_downside": {
                "extra_value": 0,
                "ceiling": downside_ceiling,
                "buyer_net": downside_ceiling - fee,
                "corridor_empty": downside_empty,
            },
        }
    )
    return result


def _decide_household(obs, arm):
    normalized = str(arm).strip().lower().replace("-", "_")
    ordinary_arms = {"ordinary", "free", "incumbent", "payg", "pay_per_use", "exception"}
    paid_arms = {
        "menu",
        "matched",
        "fixed",
        "subscription",
        "candidate",
        "paid",
        "benchmark",
        "honest",
    }
    diagnostic_arms = {"diagnostic", "diagnostics", "report"}
    if normalized in ordinary_arms or (normalized not in paid_arms and normalized not in diagnostic_arms):
        return _household_zero()
    missing = _first_missing(obs, _HOUSEHOLD_REQUIRED)
    if missing is not None:
        return {"ask": missing}
    if normalized in diagnostic_arms:
        return _household_diagnostics(obs)
    return _household_paid(obs)


def _ceil_div(numerator, denominator):
    return -((-numerator) // denominator)


def _linear_bounds(intercept, slope, rhs, operator):
    if operator == ">=":
        if slope > 0:
            return _ceil_div(rhs - intercept, slope), None, True
        if slope < 0:
            return None, (rhs - intercept) // slope, True
        return None, None, intercept >= rhs
    if slope > 0:
        return None, (rhs - intercept) // slope, True
    if slope < 0:
        return _ceil_div(rhs - intercept, slope), None, True
    return None, None, intercept <= rhs


def _min_nonnegative_integer(constraints):
    lower = 0
    upper = None
    for intercept, slope, rhs, operator in constraints:
        low, high, feasible = _linear_bounds(intercept, slope, rhs, operator)
        if not feasible:
            return None
        if low is not None:
            lower = max(lower, low)
        if high is not None:
            upper = high if upper is None else min(upper, high)
    if upper is not None and lower > upper:
        return None
    return lower


def _seller_min_events(base_value, event_spread, fixed, service_per_event):
    joint_spread = event_spread - service_per_event
    return _min_nonnegative_integer(
        (
            (base_value, event_spread, 2, ">="),
            (base_value - fixed, joint_spread, 2, ">="),
        )
    )


def _seller_min_events_at_fee(base_value, event_spread, fixed, service_per_event, fee):
    if fee < 1:
        return None
    return _min_nonnegative_integer(
        (
            (base_value, event_spread, fee + 1, ">="),
            (fixed, service_per_event, fee - 1, "<="),
        )
    )


def _seller_zero():
    return {
        "ceiling": 0,
        "floor": 0,
        "min_events": None,
        "buyer_net": 0,
        "operator_net": 0,
        "offer": False,
    }


_SELLER_REQUIRED = (
    "events",
    "event_value",
    "outside_per_event",
    "service_per_event",
    "base_value",
    "fixed",
    "fee",
    "capacity",
    "rights",
)


def _seller_values(obs):
    events = _as_int(_value(obs, "events"))
    event_value = _as_int(_value(obs, "event_value"))
    outside = _as_int(_value(obs, "outside_per_event"))
    service = _as_int(_value(obs, "service_per_event"))
    base = _as_int(_value(obs, "base_value"))
    fixed = _as_int(_value(obs, "fixed"))
    fee = _as_int(_value(obs, "fee"))
    capacity = _as_bool(_value(obs, "capacity"))
    rights = _as_bool(_value(obs, "rights"))
    spread = event_value - outside
    ceiling = base + events * spread
    floor = fixed + events * service
    return events, spread, service, base, fixed, fee, capacity, rights, ceiling, floor


def _seller_paid(obs):
    complete = _complete(obs, _SELLER_REQUIRED)
    _, spread, service, base, fixed, fee, capacity, rights, ceiling, floor = _seller_values(obs)
    authorized = capacity and rights
    buyer_net = ceiling - fee
    operator_net = fee - floor
    min_events = None
    if complete and authorized:
        min_events = _seller_min_events(base, spread, fixed, service)
    offer = complete and authorized and _fee_in_corridor(fee, ceiling, floor)
    return {
        "ceiling": ceiling,
        "floor": floor,
        "min_events": min_events,
        "buyer_net": buyer_net,
        "operator_net": operator_net,
        "offer": offer,
    }


def _scale_scenarios(ceiling, floor):
    rows = []
    for accounts in (1000, 10000, 100000):
        for firm_share in (0, 25, 50, 75, 100):
            firm_accounts = accounts * firm_share // 100
            rows.append(
                {
                    "accounts": accounts,
                    "firm_share_percent": firm_share,
                    "firm_accounts": firm_accounts,
                    "household_accounts": accounts - firm_accounts,
                    "confirmed_partner_cash": 0,
                    "ceiling_if_all_firm_accounts_identical": ceiling * firm_accounts,
                    "floor_if_all_firm_accounts_identical": floor * firm_accounts,
                    "scenario_only": True,
                    "forecast": False,
                }
            )
    return rows


def _seller_diagnostics(obs):
    result = _seller_paid(obs)
    events, spread, service, base, fixed, fee, capacity, rights, ceiling, floor = _seller_values(obs)
    complete = _complete(obs, _SELLER_REQUIRED)
    authorized = capacity and rights
    lower, upper, empty = _corridor(ceiling, floor)
    min_at_fee = None
    if complete and authorized:
        min_at_fee = _seller_min_events_at_fee(base, spread, fixed, service, fee)
    downside_ceiling = events * spread
    _, _, downside_empty = _corridor(downside_ceiling, floor)
    result.update(
        {
            "event_spread": spread,
            "outside_option_per_event": _as_int(_value(obs, "outside_per_event")),
            "total_surplus": ceiling - floor,
            "corridor_lower": lower,
            "corridor_upper": upper,
            "corridor_empty": empty,
            "capacity": capacity,
            "rights": rights,
            "rights_withheld": not rights,
            "capacity_withheld": not capacity,
            "min_events_at_fee": min_at_fee,
            "fixed_acquisition_separation_available": False,
            "stressed_downside": {
                "base_value": 0,
                "ceiling": downside_ceiling,
                "buyer_net": downside_ceiling - fee,
                "corridor_empty": downside_empty,
            },
            "scale_scenarios": _scale_scenarios(ceiling, floor),
        }
    )
    return result


def _decide_seller(obs, arm):
    normalized = str(arm).strip().lower().replace("-", "_")
    ordinary_arms = {"ordinary", "free", "incumbent"}
    exception_arms = {"exception", "payg", "pay_per_use", "single_event"}
    paid_arms = {
        "seller",
        "matched",
        "fixed",
        "recurring",
        "coordination",
        "contract",
        "candidate",
        "paid",
        "benchmark",
        "honest",
    }
    diagnostic_arms = {"diagnostic", "diagnostics", "report"}
    if normalized in ordinary_arms or normalized in exception_arms or (
        normalized not in paid_arms and normalized not in diagnostic_arms
    ):
        return _seller_zero()
    missing = _first_missing(obs, _SELLER_REQUIRED)
    if missing is not None:
        return {"ask": missing}
    if normalized in diagnostic_arms:
        return _seller_diagnostics(obs)
    return _seller_paid(obs)


_FUNNEL_KEYS = (
    "invitation_numerator",
    "invitation_denominator",
    "purchase_numerator",
    "purchase_denominator",
    "renewal_numerator",
    "renewal_denominator",
    "failed_invitations",
    "duplicate_events",
    "failed_payments",
    "refunds",
    "active_unused",
    "cancellations",
    "late_renewals",
    "new_contacts",
)


def _empty_funnel():
    return {key: 0 for key in _FUNNEL_KEYS}


def _funnel_report(events):
    report = _empty_funnel()
    for event in events:
        if not isinstance(event, dict):
            continue
        kind = str(event.get("type", ""))
        if kind == "duplicate" or event.get("duplicate") is True:
            report["duplicate_events"] += 1
            continue
        if kind in {"eligible_assignment", "assignment", "invitation_assigned"}:
            report["invitation_denominator"] += 1
        elif kind in {"invitation_delivered", "invite_delivered", "delivered"}:
            report["invitation_numerator"] += 1
        elif kind in {"invitation_failed", "nondelivery", "failed_invitation"}:
            report["failed_invitations"] += 1
        elif kind in {"payment_success", "purchase", "paid"}:
            report["purchase_numerator"] += 1
        elif kind in {"payment_failure", "failed_payment"}:
            report["failed_payments"] += 1
        elif kind == "refund":
            report["refunds"] += 1
        elif kind in {"renewal_due", "due_for_renewal"}:
            report["renewal_denominator"] += 1
        elif kind in {"renewal_success", "renewal", "renewed"}:
            report["renewal_numerator"] += 1
        elif kind == "late_renewal":
            report["late_renewals"] += 1
            report["renewal_numerator"] += 1
        elif kind == "active_unused":
            report["active_unused"] += 1
        elif kind in {"cancellation", "cancelled", "canceled"}:
            report["cancellations"] += 1
        elif kind == "new_contact":
            report["new_contacts"] += 1
    report["purchase_denominator"] = report["invitation_numerator"]
    report["purchase_numerator"] = max(0, report["purchase_numerator"] - report["refunds"])
    return report


def _decide_funnel(obs):
    events = None
    if isinstance(obs, dict):
        if isinstance(obs.get("funnel_events"), list):
            events = obs["funnel_events"]
        elif isinstance(obs.get("events"), list):
            events = obs["events"]
    if events is not None:
        return _funnel_report(events)
    report = _empty_funnel()
    source = obs.get("funnel", obs) if isinstance(obs, dict) else {}
    if isinstance(source, dict):
        for key in _FUNNEL_KEYS:
            if key in source:
                report[key] = _as_int(source[key])
    return report


def decide(obs, arm):
    if not isinstance(obs, dict):
        return {"offer": False}
    kind = obs.get("kind")
    if kind == "household" or "months" in obs or "months" in _answers(obs):
        return _decide_household(obs, arm)
    if kind == "seller" or "event_value" in obs or "event_value" in _answers(obs):
        return _decide_seller(obs, arm)
    if kind in {"funnel", "instrumentation"}:
        return _decide_funnel(obs)
    return {"offer": False}


if __name__ == "__main__":
    assert _round_half_up_rate(25 * 200) == 1
    assert _round_half_up_rate(24 * 200) == 0
    assert _postage_benefit([1000] * 12, 1000, 50) == 600
    assert _postage_benefit([12000] + [0] * 11, 1000, 50) == 50

    household = {
        "kind": "household",
        "months": [1000] * 12,
        "rate_bp": 1000,
        "cap": 50,
        "pack": 100,
        "ordinary_benefit": 200,
        "extra_value": 50,
        "fee": 400,
        "cost": 300,
        "new_margin": 50,
        "answers": {},
    }
    result = decide(household, "menu")
    assert result == {
        "ceiling": 550,
        "floor": 250,
        "buyer_net": 150,
        "operator_net": 150,
        "offer": True,
    }
    assert decide(household, "matched") == result
    assert decide(household, "ordinary") == _household_zero()
    assert decide(dict(household, ordinary_benefit=750), "menu")["offer"] is False
    assert decide(dict(household, fee=550), "menu")["offer"] is False
    assert decide(dict(household, fee=0), "menu")["offer"] is False
    assert decide({k: v for k, v in household.items() if k != "fee"}, "menu") == {"ask": "fee"}

    household_diagnostics = decide(household, "diagnostics")
    assert len(household_diagnostics["cap_surfaces"]) == 3
    assert household_diagnostics["corridor_empty"] is False
    assert household_diagnostics["stressed_downside"]["extra_value"] == 0

    surfaces = _cap_surfaces([1000] * 12, 1000, 250, 100, 50, 200)
    assert [row["cap"] for row in surfaces] == [0, 5000, 10000]
    assert surfaces[0]["corridor_empty"] is True
    assert surfaces[1]["corridor_empty"] is False

    seller = {
        "kind": "seller",
        "events": 10,
        "event_value": 100,
        "outside_per_event": 20,
        "service_per_event": 30,
        "base_value": 100,
        "fixed": 98,
        "fee": 500,
        "capacity": True,
        "rights": True,
        "answers": {},
    }
    seller_result = decide(seller, "seller")
    assert seller_result == {
        "ceiling": 900,
        "floor": 398,
        "min_events": 0,
        "buyer_net": 400,
        "operator_net": 102,
        "offer": True,
    }
    assert decide(seller, "matched") == seller_result
    assert decide(seller, "ordinary") == _seller_zero()
    assert decide(seller, "exception") == _seller_zero()
    assert decide(dict(seller, rights=False), "seller")["offer"] is False
    assert decide(dict(seller, rights=False), "seller")["min_events"] is None
    assert decide(dict(seller, capacity=False), "seller")["offer"] is False
    assert decide(dict(seller, fee=0), "seller")["offer"] is False
    assert decide({k: v for k, v in seller.items() if k != "rights"}, "seller") == {"ask": "rights"}

    seller_diagnostics = decide(seller, "diagnostics")
    assert seller_diagnostics["min_events_at_fee"] == 6
    assert seller_diagnostics["rights"] is True
    assert len(seller_diagnostics["scale_scenarios"]) == 15
    assert all(row["confirmed_partner_cash"] == 0 for row in seller_diagnostics["scale_scenarios"])

    assert _seller_min_events(0, 100, 0, 40) == 1
    assert _seller_min_events(100, 0, 98, 0) == 0
    assert _seller_min_events(100, 0, 99, 0) is None
    assert _seller_min_events(2, 0, -100, 0) == 0
    assert _seller_min_events(0, -1, 0, 0) is None
    assert _seller_min_events_at_fee(0, 100, 0, 40, 50) == 1
    assert _seller_min_events_at_fee(0, 100, 0, 40, 0) is None

    funnel_events = (
        [{"type": "eligible_assignment"} for _ in range(10)]
        + [{"type": "invitation_delivered"} for _ in range(8)]
        + [{"type": "invitation_failed"} for _ in range(2)]
        + [{"type": "duplicate"} for _ in range(2)]
        + [{"type": "payment_success"} for _ in range(5)]
        + [{"type": "payment_failure"} for _ in range(2)]
        + [{"type": "refund"}]
        + [{"type": "active_unused"}]
        + [{"type": "renewal_due"} for _ in range(4)]
        + [{"type": "renewal_success"} for _ in range(2)]
        + [{"type": "late_renewal"}]
        + [{"type": "cancellation"}]
    )
    funnel = _funnel_report(funnel_events)
    assert funnel["invitation_numerator"] == 8
    assert funnel["invitation_denominator"] == 10
    assert funnel["purchase_numerator"] == 4
    assert funnel["purchase_denominator"] == 8
    assert funnel["renewal_numerator"] == 3
    assert funnel["renewal_denominator"] == 4
    assert funnel["failed_invitations"] == 2
    assert funnel["duplicate_events"] == 2
    assert funnel["failed_payments"] == 2
    assert funnel["refunds"] == 1
    assert funnel["active_unused"] == 1
    assert funnel["cancellations"] == 1
    assert funnel["late_renewals"] == 1
    assert funnel["new_contacts"] == 0

    import json

    json.dumps(result)
    json.dumps(seller_result)
    json.dumps(funnel)
    json.dumps(household_diagnostics)
    json.dumps(seller_diagnostics)
    assert decide(household, "menu") == decide(dict(household), "menu")
