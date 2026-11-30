"""The family financial plan: its money maths, the SIP and tax checks, and what it may and may not say.

    python3 -m unittest discover -s ria_engine/tests -v
"""
import datetime
import json
import os
import re
import tempfile
import unittest

from ria_engine import db as dbmod
from ria_engine import financial_plan as fp
from ria_engine import server

AS_OF = '2026-11-30'
PAN1, PAN2, MOBILE, EMAIL = 'ZZZPR1234Z', 'ZZZPM1234Z', '9876543210', 'zz.ravi@example.test'


def stores():
    clients = [{'id': 'c1', 'cmsName': 'ZZ Ravi Plan', 'pan': PAN1, 'mobile': MOBILE, 'email': EMAIL, 'address': '12 ZZ Street', 'bankAccount': '123456789012',
                'dob': '1985-04-10', 'riskProfile': 'Moderate', 'clientCode': 'ZZ001', 'annualIncome': 2400000,
                'family': [{'name': 'ZZ Aarav', 'relation': 'Son', 'dob': '2015-06-01'}, {'name': 'ZZ Anya', 'relation': 'Daughter', 'dob': '2019-02-01'}]},
               {'id': 'c2', 'cmsName': 'ZZ Meera Plan', 'pan': PAN2, 'dob': '1988-09-20', 'clientCode': 'ZZ002'}]
    h = lambda i, c, n, inv, cur, d, x=None: {'id': i, 'clientId': c, 'schemeName': n, 'invested': inv, 'current': cur, 'purchaseDate': d, 'xirr': x}
    hold = [h('h1', 'c1', 'Quant Flexi Cap Gr Reg Plan', 300000, 420000, '2021-01-05'),
            h('h2', 'c1', 'Tata Flexi Cap Reg Gr', 150000, 160000, '2022-03-05', 0.0),
            h('h3', 'c1', 'ICICI Pru Corp Bond Gr', 100000, 112000, '2023-01-05'),
            h('h4', 'c2', 'Parag Parikh Flexi Cap Fund Regular Growth', 7500, 8100, '2025-04-05'),
            h('h5', 'c2', 'HDFC Balanced Advantage Fund Regular Growth', 60000, 66000, '2026-06-05')]
    sips = [{'id': 's1', 'clientId': 'c1', 'schemeName': 'Quant Flexi Cap Gr Reg Plan', 'monthlyAmount': 5000, 'startDate': '2021-01-05', 'sipDate': 5, 'status': 'Active', 'invested': 300000},
            {'id': 's2', 'clientId': 'c2', 'schemeName': 'Parag Parikh Flexi Cap Fund Regular Growth', 'monthlyAmount': 4500, 'startDate': '2025-04-05', 'sipDate': 5, 'status': 'Active', 'invested': 7500},
            {'id': 's3', 'clientId': 'c1', 'schemeName': 'Tata Flexi Cap Reg Gr', 'monthlyAmount': 5000, 'startDate': '2022-03-05', 'sipDate': 5, 'status': 'Cancelled'}]
    return {'clients': clients, 'platformHoldings': hold, 'platformSips': sips, 'transactions': [], 'schemes': [], 'team': []}


REQ = {'client_ids': ['c1', 'c2'], 'monthly_expenses': 80000, 'as_of': AS_OF,
       'goals': [{'name': 'Aarav UG', 'kind': 'education', 'year': 2033, 'cost_today': 2500000},
                 {'name': 'Anya UG', 'kind': 'education', 'year': 2037, 'cost_today': 2500000}]}


class MathTest(unittest.TestCase):
    def test_flat_sip_matches_the_annuity_formula(self):
        i = fp.monthly_rate(12.0)
        for years in (1, 5, 15):
            want = 10000 * ((1 + i) ** (12 * years) - 1) / i
            self.assertAlmostEqual(fp.fv_stepup_sip(10000, 12.0, years, 0), want, delta=0.01)

    def test_step_up_sip_by_hand(self):
        i = fp.monthly_rate(10.0)
        year = ((1 + i) ** 12 - 1) / i
        want = 1000 * year * 1.10 + 1100 * year            # year 1 grows a further year; year 2 is 10% higher
        self.assertAlmostEqual(fp.fv_stepup_sip(1000, 10.0, 2, 10.0), want, delta=1e-6)

    def test_required_sip_reaches_the_target_and_flat_needs_about_twice(self):
        need = fp.required_sip(1e7, 10.0, 20, 10.0)
        self.assertAlmostEqual(fp.fv_stepup_sip(need, 10.0, 20, 10.0), 1e7, delta=1)
        ratio = fp.required_sip(1e7, 10.0, 20, 0.0) / need
        self.assertTrue(1.7 < ratio < 2.4, ratio)

    def test_growing_annuity_pv(self):
        self.assertAlmostEqual(fp.growing_annuity_pv(100000, 6.0, 6.0, 30), 3000000, delta=0.01)   # r = g: N × first year
        brute = sum(100000 * 1.06 ** k / 1.08 ** k for k in range(35))                             # paid at the start of each year
        self.assertAlmostEqual(fp.growing_annuity_pv(100000, 8.0, 6.0, 35), brute, delta=0.01)

    def test_xirr(self):
        d0 = datetime.date(2024, 1, 1)
        self.assertAlmostEqual(fp.xirr([(d0, -100), (d0 + datetime.timedelta(days=365), 110)]), 0.10, places=6)
        r = 0.12
        flows = [(fp.add_months(d0, k), -1000) for k in range(24)]
        end = fp.add_months(d0, 24)
        flows.append((end, sum(1000 * (1 + r) ** ((end - d).days / 365.0) for d, _ in flows)))
        self.assertAlmostEqual(fp.xirr(flows), r, places=5)
        self.assertIsNone(fp.xirr([(d0, -100)]))

    def test_instalments_and_next_due(self):
        a = fp.parse_date(AS_OF)
        self.assertEqual(fp.instalments_due(datetime.date(2025, 4, 5), a, 5), 20)
        self.assertEqual(fp.next_due(a, 5), datetime.date(2026, 12, 5))
        self.assertEqual(fp.rupees(4284560.67), '₹42,84,561')


class PlanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.p = fp.build(REQ, stores())

    def test_fourteen_sections_and_status(self):
        self.assertEqual([s['n'] for s in self.p['sections']], list(range(15)))
        self.assertIn('DRAFT for advisor review', self.p['status'])
        self.assertIn('DRAFT for advisor review', self.p['answer'])

    def test_retirement_runs_to_the_younger_spouse_age_100(self):
        a = self.p['assumptions']
        self.assertEqual(a['younger_member'], 'ZZ Meera Plan')
        self.assertEqual(a['horizon_end_year'], 1988 + 100)
        ret = next(g for g in self.p['goals'] if g['kind'] == 'retirement')
        self.assertEqual(ret['year'], 1985 + 60)
        first = 80000 * 12 * 1.06 ** (2045 - 2026)
        self.assertAlmostEqual(ret['future'], fp.growing_annuity_pv(first, 8.0, 6.0, 2088 - 2045), delta=5)
        self.assertEqual([round(s['post']) for s in ret['sensitivity']], [7, 8, 9])
        self.assertGreater(ret['sensitivity'][0]['corpus'], ret['sensitivity'][2]['corpus'])

    def test_education_goal_and_step_up_sip(self):
        g = next(x for x in self.p['goals'] if x['name'] == 'Aarav UG')
        self.assertAlmostEqual(g['future_total'], 2500000 * 1.08 ** 7, delta=1)
        self.assertAlmostEqual(fp.fv_stepup_sip(g['sip_step'], g['ret_rate'], g['years'], 10) + g['seed_fv'], g['future_total'], delta=5)
        self.assertGreater(g['sip_flat'], g['sip_step'])

    def test_missing_instalments_and_stopped_sip(self):
        f = ' '.join(self.p['sip_findings'])
        self.assertRegex(f, r'ZZ Meera Plan, Parag Parikh Flexi Cap Fund Regular Growth: 20 instalments of ₹4,500 .*₹90,000 expected\) but only ₹7,500 is invested — about 18 instalment')
        self.assertIn('Stopped SIP — ZZ Ravi Plan, Tata Flexi Cap Reg Gr', f)
        self.assertIn('No step-up', f)
        self.assertNotIn('Quant Flexi Cap Gr Reg Plan: ', ' '.join(x for x in self.p['sip_findings'] if 'Missing' in x))   # 71 × ₹5,000 vs ₹3,00,000: within 60%

    def test_approximate_xirr_labels(self):
        by = {r['fund']: r['xirr'] for r in self.p['performance']}
        self.assertTrue(by['Quant Flexi Cap Gr Reg Plan']['label'].startswith('about '))
        self.assertTrue(by['HDFC Balanced Advantage Fund Regular Growth']['label'].startswith('too short to judge'))
        self.assertTrue(any('XIRR 0.00%' in x and 'Tata Flexi Cap' in x for x in self.p['inconsistencies']))

    def test_two_pans_two_point_five_lakh(self):
        t = self.p['tax']
        self.assertEqual(t['combined_exempt'], 250000)
        for m in t['members']:
            self.assertLessEqual(m['harvest'], 125000)
        ravi = next(m for m in t['members'] if m['member'] == 'ZZ Ravi Plan')
        self.assertEqual(ravi['lt_equity_gain'], 120000 + 10000)            # Quant and Tata, both over 12 months; the bond fund is not equity
        self.assertIn('₹2,50,000 across 2 members', json.dumps(self.p['sections'], ensure_ascii=False))

    def test_assumed_inputs_are_marked_and_listed(self):
        self.assertTrue(any('ZZ Meera Plan: risk profile Moderate' in a for a in self.p['assumed']))
        need = ' '.join(self.p['info_needed'])
        for w in ('Annual income of ZZ Meera Plan', 'Tax regime', 'EPF / PPF / NPS', 'Loans and EMIs', 'insurance', 'CAS with purchase dates', 'Bank account each SIP'):
            self.assertIn(w, need)
        self.assertNotIn('Annual income of ZZ Ravi Plan', need)
        p2 = fp.build(dict(REQ, monthly_expenses=None), stores())
        self.assertIn('Monthly household expenses ₹50,000', p2['assumed'])

    def test_scenarios_and_plan_a(self):
        s = self.p['scenarios']
        self.assertEqual([x['funded'] for x in s][-1], [100.0] * len(self.p['goals']))
        self.assertLess(s[0]['funded'][-1], s[1]['funded'][-1])            # a step-up funds more than flat SIPs
        self.assertAlmostEqual(sum(r['plan_a'] for r in self.p['plan_a']), self.p['plan_a_total'], delta=1)

    def test_compliant_words_and_no_personal_details(self):
        blob = json.dumps(self.p, ensure_ascii=False)
        self.assertIsNone(re.search(r'\b(buy|sell)\b', blob, re.I))
        for secret in (PAN1, PAN2, MOBILE, EMAIL, '12 ZZ Street', '123456789012'):
            self.assertNotIn(secret, blob)
        acts = {r['action'] for rows in self.p['playbook'].values() for r in rows}
        self.assertTrue(acts <= {'Hold', 'Reduce', 'Switch', 'Review'}, acts)
        self.assertEqual(fp.clean('Do not sell or buy now'), 'Do not Redeem or Add now')

    def test_unknown_client_is_refused(self):
        with self.assertRaises(LookupError):
            fp.build(dict(REQ, client_ids=['nobody']), stores())
        with self.assertRaises(ValueError):
            fp.build({'as_of': AS_OF}, stores())


class EndpointTest(unittest.TestCase):
    def test_saved_as_financial_plan(self):
        store = dbmod.Store(os.path.join(tempfile.mkdtemp(), 'ria.sqlite'))
        e = server.Engine(store)
        p = e.financial_plan(dict(REQ, stores=stores(), user={'email': 'zz@test'}))
        self.assertTrue(p['plan_id'].startswith('an_'))
        self.assertEqual(store.counts()['financial_plans'], 1)
        self.assertEqual(store.history('c1')[0]['kind'], 'financial_plan')
        self.assertEqual(store.last_recommendations('c1'), {})            # a plan never counts as the client's last analysis
        store.close()


if __name__ == '__main__':
    unittest.main()
