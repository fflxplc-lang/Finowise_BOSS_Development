"""NSE FII / DII in the Market Pulse (24-12-2026): what the chat shows from the rows Node fetched from NSE — no network.

    python3 -m unittest ria_engine.tests.test_nse_pulse -v
"""
import re
import unittest

from ria_engine.research import pulse as P

ROWS = {'rows': [{'category': 'DII', 'date': '23-Dec-2026', 'buyValue': '18000.50', 'sellValue': '16500.25', 'netValue': '1500.25'},
                 {'category': 'FII/FPI', 'date': '23-Dec-2026', 'buyValue': '12000.00', 'sellValue': '12800.00', 'netValue': '-800.00'}],
        'source': 'NSE', 'fetchedAt': '2026-12-23T12:00:00Z'}
ORDER = re.compile(r'\b(buy|sell)\b', re.I)


def ask(fd):
    return '\n'.join(P.answer({'FIIDII': fd}, 'en', lambda q: ''))


class NsePulse(unittest.TestCase):
    def test_need_asks_node_for_fiidii(self):
        self.assertIn({'key': 'FIIDII', 'kind': 'fiidii'}, P.need())

    def test_table_as_of_and_source(self):
        a = ask(ROWS)
        self.assertIn('**FII / DII cash flows (₹ crore, 23-Dec-2026)**', a)
        self.assertIn('| Category | Gross purchases | Gross sales | Net |', a)
        self.assertIn('| FII/FPI | 12,000.00 | 12,800.00 | **−800.00** |', a)
        self.assertIn('| DII | 18,000.50 | 16,500.25 | **+1,500.25** |', a)
        self.assertIn('_As of 23-Dec-2026 · Source: NSE (provisional FII / DII cash-market data)_', a)
        self.assertIn('FII/FPI: net outflow of ₹800 cr.', a)

    def test_no_order_words_although_nse_fields_say_buy_sell(self):
        self.assertIsNone(ORDER.search(ask(ROWS)))

    def test_failed_read_is_named_not_guessed(self):
        a = ask({'error': 'NSE answered 401'})
        self.assertIn('FII / DII cash flows: not available — NSE answered 401.', a)
        self.assertNotIn('As of', a.split('FII / DII cash flows')[1])

    def test_last_good_fetch_is_labelled(self):
        a = ask(dict(ROWS, stale=True))
        self.assertIn('— last good fetch; NSE did not answer just now', a)

    def test_rows_without_a_number_are_left_out(self):
        a = ask({'rows': [{'category': 'DII', 'date': '23-Dec-2026', 'buyValue': '', 'sellValue': '', 'netValue': 'n/a'}]})
        self.assertIn('not available', a)


if __name__ == '__main__':
    unittest.main()
